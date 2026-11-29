export * as SessionNetwork from "./network"

import net from "node:net"
import { SessionV1 } from "@sente-ai/core/v1/session"
import { isRecord } from "@/util/record"
import { ProviderQuota } from "@/provider/quota"

/**
 * Waiting out a lost network connection.
 *
 * A request that never reached the server (DNS failed, no route, connection
 * refused or dropped) is not a provider failure: nothing was billed and the same
 * request will work once the machine is back online. The normal retry budget
 * (five tries, about a minute) used to run out during an ordinary Wi-Fi drop and
 * the turn ended in a red error. Instead, keep the turn open, check quietly
 * whether the network is back, and send the request again as soon as it is.
 */

const OFFLINE_CODES = [
  "ENOTFOUND",
  "EAI_AGAIN",
  "EAI_NONAME",
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "ETIMEDOUT",
  "ENETUNREACH",
  "ENETDOWN",
  "EHOSTUNREACH",
  "EHOSTDOWN",
  "EPIPE",
  "ConnectionRefused",
  "ConnectionClosed",
  "FailedToOpenSocket",
]

const OFFLINE_TEXT = new RegExp(
  [
    "cannot connect to api",
    "unable to connect",
    "fetch failed",
    "failed to fetch",
    "getaddrinfo",
    "network (?:is )?unreachable",
    "no route to host",
    "socket connection was closed",
    "socket hang up",
    "connection reset",
    "connection refused",
    "connection closed",
    "internet connection appears to be offline",
    ...OFFLINE_CODES.map((code) => `\\b${code}\\b`),
  ].join("|"),
  "i",
)

// No error code at all: the request just went silent. Silent Wi-Fi loss or waking from sleep looks
// like this, but so does a slow provider, so these only count when the independent check also fails.
const SILENT_CODES = ["ProviderHeaderTimeoutError", "ProviderResponseStreamError"]

/** A connection error with a code (refused, reset, DNS): the request surely got no answer. */
export function noResponse(error: unknown): boolean {
  if (!offline(error)) return false
  if (!isRecord(error) || !isRecord(error.data) || !isRecord(error.data.metadata)) return true
  return !SILENT_CODES.includes(String(error.data.metadata.code))
}

/**
 * Whether `error` may mean the request could not reach the server (no HTTP status came back).
 * Only a hint: the caller confirms with `online()` (several independent hosts) before waiting.
 */
export function offline(error: unknown): boolean {
  if (!isRecord(error)) return false
  const data = isRecord(error.data) ? error.data : undefined
  if (!data) return false
  if (SessionV1.APIError.isInstance(error)) {
    // An HTTP status means the server answered; that is a provider problem, not a lost connection.
    if (error.data.statusCode !== undefined) return false
    const code = isRecord(error.data.metadata) ? error.data.metadata.code : undefined
    if (typeof code === "string" && (OFFLINE_CODES.includes(code) || SILENT_CODES.includes(code))) return true
    return OFFLINE_TEXT.test(error.data.message)
  }
  if (error.name !== "UnknownError") return false
  return typeof data.message === "string" && OFFLINE_TEXT.test(data.message)
}

export function waitingNote(lang: "ja" | "en" = ProviderQuota.language()): string {
  return lang === "ja"
    ? "ネットの接続を待っています。つながったら自動で続けます"
    : "Waiting for the network. Will continue automatically once connected"
}

export function unstableNote(lang: "ja" | "en" = ProviderQuota.language()): string {
  return lang === "ja" ? "接続が不安定なため、もう一度つないでいます" : "Connection is unstable; reconnecting"
}

/**
 * Longest one outage may be waited out. Default 12h in the interactive screen, 10 minutes for
 * non-interactive runs (`sente run`, scripts, CI) so they still end. `SENTE_OFFLINE_WAIT_MS=0` turns waiting off.
 */
export function maxWaitMs(env: Record<string, string | undefined> = process.env): number {
  const raw = env.SENTE_OFFLINE_WAIT_MS
  const fallback = env.SENTE_NONINTERACTIVE === "1" ? 10 * 60 * 1000 : 12 * 60 * 60 * 1000
  if (raw === undefined || raw.trim() === "") return fallback
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : fallback
}

/**
 * When the current outage began, per session, so it survives the turn being run again
 * (SessionAutoResume builds a fresh retry schedule each time, at most a minute later). An entry not
 * touched for OUTAGE_GAP_MS belongs to an earlier, finished outage and is ignored.
 */
const OUTAGE_GAP_MS = 2 * 60 * 1000
const outages = new Map<string, { start: number; last: number }>()
export function outageStart(key: string | undefined, now: number): number {
  if (!key) return now
  const known = outages.get(key)
  if (known && now - known.last < OUTAGE_GAP_MS) {
    known.last = now
    return known.start
  }
  outages.set(key, { start: now, last: now })
  return now
}
export function outageEnd(key: string | undefined) {
  if (key) outages.delete(key)
}

export const PROBE_INTERVAL_MS = 3000
const PROBE_TIMEOUT_MS = 4000
const DEFAULT_HOST = "api.teai.io"

/**
 * `host:port` of the endpoint the request went to: the proxy when one is configured (requests go
 * through it), else a host named in the error, else the URL that failed, else teai.
 */
export function probeHost(
  input: { url?: string; message?: string },
  env: Record<string, string | undefined> = process.env,
): string {
  const proxy = env.HTTPS_PROXY || env.https_proxy || env.ALL_PROXY || env.all_proxy
  const fromURL = (raw: string, secure: string) => {
    try {
      const url = new URL(raw)
      if (url.hostname) return `${url.hostname}:${url.port || (url.protocol === secure ? "443" : "80")}`
    } catch {}
    return undefined
  }
  if (proxy) {
    const found = fromURL(proxy, "https:")
    if (found) return found
  }
  const named = input.message?.match(/(?:ENOTFOUND|EAI_AGAIN|getaddrinfo \w+)\s+([a-z0-9.-]+\.[a-z]{2,})/i)?.[1]
  if (named) return `${named}:443`
  if (input.url) {
    const found = fromURL(input.url, "https:")
    if (found) return found
  }
  return `${DEFAULT_HOST}:443`
}

function split(target: string): { host: string; port: number } {
  const ipv6 = target.match(/^\[([^\]]+)\](?::(\d+))?$/)
  if (ipv6) return { host: ipv6[1]!, port: ipv6[2] ? Number(ipv6[2]) : 443 }
  const at = target.lastIndexOf(":")
  const port = at > 0 ? Number(target.slice(at + 1)) : NaN
  if (Number.isInteger(port) && !target.slice(0, at).includes(":")) return { host: target.slice(0, at), port }
  return { host: target, port: 443 }
}

/**
 * Whether waiting for the network makes sense for this request. Not for a model server on this
 * machine (Ollama, LM Studio...: it being down is never a lost network), and not behind a proxy on
 * this machine (it always answers, so it cannot tell us whether the internet is back).
 */
export function waitable(input: { url?: string; message?: string }, env: Record<string, string | undefined> = process.env) {
  if (loopback(probeHost(input, {}))) return false
  const proxy = env.HTTPS_PROXY || env.https_proxy || env.ALL_PROXY || env.all_proxy
  if (proxy && loopback(probeHost(input, env))) return false
  return true
}

/** A host on this machine. */
export function loopback(target: string): boolean {
  const host = split(target).host.toLowerCase()
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "::1" ||
    host === "0.0.0.0" ||
    /^127\./.test(host) ||
    /^::ffff:127\./.test(host)
  )
}

/**
 * Hosts that are up whenever the internet is: a TCP connect only (no data is sent). IP literals so the
 * check does not depend on DNS. Used to tell "the network is gone" from "this one endpoint is down".
 */
export const ANCHORS = [`${DEFAULT_HOST}:443`, "1.1.1.1:443", "8.8.8.8:443"]

/** `SENTE_OFFLINE_ANCHORS=host:port,...` replaces them (end-to-end checks simulate a dead network with it). */
export function anchors(env: Record<string, string | undefined> = process.env): string[] {
  const list = env.SENTE_OFFLINE_ANCHORS?.split(",").map((a) => a.trim()).filter(Boolean)
  return list?.length ? list : ANCHORS
}

/** True when the endpoint or any anchor answers. False only when nothing does: the network is gone. */
export async function online(
  target: string,
  probe: (target: string) => Promise<boolean> = reachable,
  others: string[] = anchors(),
): Promise<boolean> {
  const all = [target, ...others.filter((a) => a !== target)]
  return new Promise((resolve) => {
    let left = all.length
    for (const t of all)
      probe(t)
        .catch(() => false)
        .then((ok) => {
          if (ok) resolve(true)
          else if (--left === 0) resolve(false)
        })
  })
}

/** One quiet check: can we open a TCP connection to `target` (`host:port`, port defaults to 443) right now? */
export function reachable(target: string, timeout = PROBE_TIMEOUT_MS): Promise<boolean> {
  const { host, port } = split(target)
  return new Promise((resolve) => {
    const socket = net.connect({ host, port })
    const done = (ok: boolean) => {
      socket.removeAllListeners()
      socket.on("error", () => {})
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(timeout, () => done(false))
    socket.once("connect", () => done(true))
    socket.once("error", () => done(false))
  })
}
