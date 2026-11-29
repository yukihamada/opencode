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

/** Whether `error` means the request could not reach the server at all (no HTTP status came back). */
export function offline(error: unknown): boolean {
  if (!isRecord(error)) return false
  const data = isRecord(error.data) ? error.data : undefined
  if (!data) return false
  if (SessionV1.APIError.isInstance(error)) {
    // An HTTP status means the server answered; that is a provider problem, not a lost connection.
    if (error.data.statusCode !== undefined) return false
    const code = isRecord(error.data.metadata) ? error.data.metadata.code : undefined
    if (typeof code === "string" && OFFLINE_CODES.includes(code)) return true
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

/** Longest a turn keeps waiting for the network (default 12h). `SENTE_OFFLINE_WAIT_MS=0` turns waiting off. */
export function maxWaitMs(env: Record<string, string | undefined> = process.env): number {
  const raw = env.SENTE_OFFLINE_WAIT_MS
  const fallback = 12 * 60 * 60 * 1000
  if (raw === undefined || raw.trim() === "") return fallback
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : fallback
}

export const PROBE_INTERVAL_MS = 3000
const PROBE_TIMEOUT_MS = 4000
const DEFAULT_HOST = "api.teai.io"

/**
 * `host:port` to probe: the proxy when one is configured (requests go through it, and a direct
 * connection may be blocked), else the model's endpoint, else a host named in the error, else teai.
 */
export function probeHost(
  input: { url?: string; message?: string },
  env: Record<string, string | undefined> = process.env,
): string {
  const proxy = env.HTTPS_PROXY || env.https_proxy || env.ALL_PROXY || env.all_proxy
  if (proxy) {
    try {
      const url = new URL(proxy)
      if (url.hostname) return `${url.hostname}:${url.port || (url.protocol === "https:" ? "443" : "80")}`
    } catch {}
  }
  if (input.url) {
    try {
      const url = new URL(input.url)
      if (url.hostname) return `${url.hostname}:${url.port || (url.protocol === "http:" ? "80" : "443")}`
    } catch {}
  }
  const named = input.message?.match(/(?:ENOTFOUND|EAI_AGAIN|getaddrinfo \w+)\s+([a-z0-9.-]+\.[a-z]{2,})/i)?.[1]
  return `${named ?? DEFAULT_HOST}:443`
}

/** One quiet check: can we open a TCP connection to `target` (`host:port`, port defaults to 443) right now? */
export function reachable(target: string, timeout = PROBE_TIMEOUT_MS): Promise<boolean> {
  const at = target.lastIndexOf(":")
  const port = at > 0 ? Number(target.slice(at + 1)) : NaN
  const host = Number.isInteger(port) ? target.slice(0, at) : target
  return new Promise((resolve) => {
    const socket = net.connect({ host, port: Number.isInteger(port) ? port : 443 })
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
