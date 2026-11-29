import { describe, expect, test } from "bun:test"
import net from "node:net"
import { LayerNode } from "@sente-ai/core/effect/layer-node"
import { SessionV1 } from "@sente-ai/core/v1/session"
import { NamedError } from "@sente-ai/core/util/error"
import { Effect, Schedule } from "effect"
import { CrossSpawnSpawner } from "@sente-ai/core/cross-spawn-spawner"
import { ProviderV2 } from "@sente-ai/core/provider"
import { SessionNetwork } from "../../src/session/network"
import { SessionRetry } from "../../src/session/retry"
import { MessageV2 } from "../../src/session/message-v2"
import { SessionStatus } from "../../src/session/status"
import { testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(LayerNode.group([SessionStatus.node, CrossSpawnSpawner.node])))
const providerID = ProviderV2.ID.make("test")

// The shapes Bun's fetch actually throws when offline (measured with Bun 1.4.4).
function bunError(message: string, code: string) {
  const e = new TypeError(message) as TypeError & { code: string }
  e.code = code
  return e
}
const dnsFail = () =>
  MessageV2.fromError(bunError("getaddrinfo ENOTFOUND api.teai.io", "ENOTFOUND"), { providerID })
const refused = () =>
  new SessionV1.APIError({
    message: "Cannot connect to API: ECONNREFUSED: Unable to connect. Is the computer able to access the url?",
    isRetryable: true,
  }).toObject()
const reset = () =>
  MessageV2.fromError(Object.assign(new Error("socket closed"), { code: "ECONNRESET" }), { providerID })
const http503 = () =>
  new SessionV1.APIError({ message: "Service Unavailable", statusCode: 503, isRetryable: true }).toObject()
const parse = (e: unknown) => e as SessionRetry.Err

describe("session.network.offline", () => {
  test("recognises a failed DNS lookup, a refused connection and a dropped socket", () => {
    expect(SessionNetwork.offline(dnsFail())).toBe(true)
    expect(SessionNetwork.offline(refused())).toBe(true)
    expect(SessionNetwork.offline(reset())).toBe(true)
  })

  test("does not treat answers from the server, aborts or other errors as offline", () => {
    expect(SessionNetwork.offline(http503())).toBe(false)
    expect(
      SessionNetwork.offline(
        new SessionV1.APIError({ message: "fetch failed", statusCode: 400, isRetryable: false }).toObject(),
      ),
    ).toBe(false)
    expect(SessionNetwork.offline(new SessionV1.AbortedError({ message: "Aborted" }).toObject())).toBe(false)
    expect(SessionNetwork.offline(new NamedError.Unknown({ message: "undefined is not a function" }).toObject())).toBe(
      false,
    )
    expect(SessionNetwork.offline(undefined)).toBe(false)
  })

  test("probes the host named in the error first, then the failed URL, then teai", () => {
    expect(
      SessionNetwork.probeHost({ url: "https://configured.example.com/v1", message: "getaddrinfo ENOTFOUND real.example.com" }),
    ).toBe("real.example.com:443")
    expect(SessionNetwork.probeHost({ url: "http://[::1]:11434/v1" })).toBe("[::1]:11434")
    expect(SessionNetwork.probeHost({ url: "https://openrouter.ai/api/v1" })).toBe("openrouter.ai:443")
    expect(SessionNetwork.probeHost({ url: "", message: "getaddrinfo ENOTFOUND api.example.com" })).toBe(
      "api.example.com:443",
    )
    expect(SessionNetwork.probeHost({})).toBe("api.teai.io:443")
    expect(SessionNetwork.probeHost({ url: "http://127.0.0.1:8123/v1" })).toBe("127.0.0.1:8123")
    expect(
      SessionNetwork.probeHost({ url: "https://api.teai.io/v1" }, { HTTPS_PROXY: "http://proxy.corp:3128" }),
    ).toBe("proxy.corp:3128")
  })

  test("speaks Japanese when the locale is Japanese", () => {
    expect(SessionNetwork.waitingNote("ja")).toContain("つながったら自動で続けます")
    expect(SessionNetwork.waitingNote("en")).toContain("continue automatically")
  })

  test("reachable is true for a listening port and false for a closed one", async () => {
    const server = net.createServer().listen(0, "127.0.0.1")
    await new Promise((r) => server.once("listening", r))
    const port = (server.address() as net.AddressInfo).port
    expect(await SessionNetwork.reachable(`127.0.0.1:${port}`)).toBe(true)
    server.close()
    await new Promise((r) => setTimeout(r, 50))
    expect(await SessionNetwork.reachable(`127.0.0.1:${port}`)).toBe(false)
    expect(await SessionNetwork.reachable("nonexistent-host-zzz.invalid", 2000)).toBe(false)
  })
})

describe("session.retry.policy offline", () => {
  it.live("waits for the network without using up retries, then retries at once", () =>
    Effect.gen(function* () {
      const notes: { attempt: number; message: string }[] = []
      let probes = 0
      const step = yield* Schedule.toStepWithMetadata(
        SessionRetry.policy({
          provider: "test",
          parse,
          set: (info) => Effect.sync(() => void notes.push({ attempt: info.attempt, message: info.message })),
          // offline for the first four checks, then back
          probe: async () => ++probes > 4,
          probeIntervalMs: 5,
          offlineWaitMs: 60_000,
        }),
      )
      // Far more failures than RETRY_MAX_RETRIES: none of them may end the turn.
      for (let i = 0; i < SessionRetry.RETRY_MAX_RETRIES + 3; i++) {
        probes = 0
        yield* step(dnsFail())
        expect(probes).toBe(5)
      }
      expect(notes.length).toBe(SessionRetry.RETRY_MAX_RETRIES + 3)
      expect(notes.every((n) => n.message === SessionNetwork.waitingNote())).toBe(true)
      // the counter shown never climbs while only the network is missing
      expect(new Set(notes.map((n) => n.attempt))).toEqual(new Set([1]))
    }),
  )

  it.live("a connection error while the network is fine uses the ordinary budget", () =>
    Effect.gen(function* () {
      const attempts: number[] = []
      const step = yield* Schedule.toStepWithMetadata(
        SessionRetry.policy({
          provider: "test",
          parse,
          set: (info) => Effect.sync(() => void attempts.push(info.attempt)),
          probe: async () => true,
          offlineWaitMs: 60_000,
        }),
      )
      const exits = yield* Effect.forEach(Array.from({ length: SessionRetry.RETRY_MAX_RETRIES + 1 }), () =>
        Effect.exit(
          step(
            new SessionV1.APIError({
              message: "Cannot connect to API: ECONNREFUSED",
              isRetryable: true,
              responseHeaders: { "retry-after-ms": "0" },
            }).toObject(),
          ),
        ),
      )
      expect(attempts).toStrictEqual([1, 2, 3, 4, 5])
      expect(exits.at(-1)?._tag).toBe("Failure")
    }),
  )

  it.live("gives up once the offline wait limit is reached", () =>
    Effect.gen(function* () {
      const notes: string[] = []
      const step = yield* Schedule.toStepWithMetadata(
        SessionRetry.policy({
          provider: "test",
          parse,
          set: (info) => Effect.sync(() => void notes.push(info.message)),
          probe: async () => false,
          probeIntervalMs: 5,
          offlineWaitMs: 30,
        }),
      )
      yield* step(dnsFail())
      // Past the limit the failure takes the ordinary retry path instead of waiting again.
      yield* Effect.exit(step(dnsFail()))
      expect(notes).toStrictEqual([SessionNetwork.waitingNote(), SessionNetwork.unstableNote()])
    }),
  )

  it.live("SENTE_OFFLINE_WAIT_MS=0 keeps the old behaviour", () =>
    Effect.gen(function* () {
      let probed = false
      const step = yield* Schedule.toStepWithMetadata(
        SessionRetry.policy({
          provider: "test",
          parse,
          set: () => Effect.void,
          probe: async () => ((probed = true), false),
          offlineWaitMs: 0,
        }),
      )
      yield* Effect.exit(step(http503()))
      expect(probed).toBe(false)
      expect(SessionNetwork.maxWaitMs({ SENTE_OFFLINE_WAIT_MS: "0" })).toBe(0)
      expect(SessionNetwork.maxWaitMs({})).toBe(12 * 60 * 60 * 1000)
    }),
  )
})

describe("session.retry.policy probe target", () => {
  it.live("probes the URL the request failed on", () =>
    Effect.gen(function* () {
      const hosts: string[] = []
      const step = yield* Schedule.toStepWithMetadata(
        SessionRetry.policy({
          provider: "test",
          url: "https://configured.example.com/v1",
          parse,
          set: () => Effect.void,
          probe: async (host) => (hosts.push(host), true),
        }),
      )
      yield* Effect.exit(
        step(
          new SessionV1.APIError({
            message: "Cannot connect to API: ECONNREFUSED",
            isRetryable: true,
            responseHeaders: { "retry-after-ms": "0" },
            metadata: { url: "http://gw.example.net:8123/v1/chat/completions" },
          }).toObject(),
        ),
      )
      yield* Effect.exit(
        step(
          new SessionV1.APIError({
            message: "Cannot connect to API: getaddrinfo ENOTFOUND other.example.com",
            isRetryable: true,
            responseHeaders: { "retry-after-ms": "0" },
          }).toObject(),
        ),
      )
      expect(hosts).toStrictEqual(["gw.example.net:8123", "other.example.com:443"])
    }),
  )
})

describe("session.network review fixes", () => {
  test("a model server on this machine is never a lost network", () => {
    for (const t of ["localhost:11434", "127.0.0.1:8080", "[::1]:11434", "foo.localhost:80", "0.0.0.0:1234"])
      expect(SessionNetwork.loopback(t)).toBe(true)
    for (const t of ["api.teai.io:443", "10.0.0.5:8123", "[2001:db8::1]:443"]) expect(SessionNetwork.loopback(t)).toBe(false)
  })

  test("a server on the local network is not waited for either", () => {
    for (const t of ["10.0.0.5:8123", "192.168.1.20:11434", "172.20.0.2:80", "[fd12::1]:443", "nas.local:8080", "100.101.1.2:11434", "box.tail1234.ts.net:11434", "nas.lan:80", "ollama:11434"])
      expect(SessionNetwork.privateHost(t)).toBe(true)
    for (const t of ["172.32.0.1:80", "api.teai.io:443", "8.8.8.8:443", "100.128.0.1:443", "[2001:db8::1]:443"])
      expect(SessionNetwork.privateHost(t)).toBe(false)
    expect(SessionNetwork.waitable({ url: "http://192.168.1.20:11434/v1" }, {})).toBe(false)
  })

  test("a failed name lookup is checked against hosts that need DNS too", () => {
    expect(SessionNetwork.dnsFailure(dnsFail())).toBe(true)
    expect(SessionNetwork.dnsFailure(refused())).toBe(false)
    expect(SessionNetwork.anchors({}, true)).toStrictEqual(SessionNetwork.NAME_ANCHORS)
    expect(SessionNetwork.anchors({}, false)).toStrictEqual(SessionNetwork.ANCHORS)
    expect(SessionNetwork.NAME_ANCHORS.every((a) => !/^\d/.test(a))).toBe(true)
    expect(SessionNetwork.anchors({ SENTE_OFFLINE_ANCHORS: "a:1, b:2" }, true)).toStrictEqual(["a:1", "b:2"])
  })

  test("a headless server waits 10 minutes by default", () => {
    expect(SessionNetwork.maxWaitMs({ SENTE_HEADLESS_SERVER: "1" })).toBe(10 * 60 * 1000)
  })

  test("resends are counted per session across reruns and forgotten after quiet time", () => {
    const key = "ses_resend_test"
    expect(SessionNetwork.resendCount(key, 0)).toBe(0)
    expect(SessionNetwork.resent(key, 1_000)).toBe(1)
    expect(SessionNetwork.resent(key, 2_000)).toBe(2)
    expect(SessionNetwork.resendCount(key, 3_000)).toBe(2)
    expect(SessionNetwork.resendCount(key, 2_000 + 11 * 60_000)).toBe(0)
    expect(SessionNetwork.resent(key, 2_000 + 11 * 60_000)).toBe(1)
  })

  test("no waiting for a local model server or behind a proxy on this machine", () => {
    expect(SessionNetwork.waitable({ url: "http://localhost:11434/v1" }, {})).toBe(false)
    expect(SessionNetwork.waitable({ url: "https://api.teai.io/v1" }, { HTTPS_PROXY: "http://127.0.0.1:7890" })).toBe(false)
    expect(SessionNetwork.waitable({ url: "https://api.teai.io/v1" }, { HTTPS_PROXY: "http://proxy.corp:3128" })).toBe(true)
    expect(SessionNetwork.waitable({ url: "https://api.teai.io/v1" }, {})).toBe(true)
  })

  test("reachable understands IPv6 literals", async () => {
    const server = net.createServer().listen(0, "::1")
    await new Promise((r) => server.once("listening", r))
    const port = (server.address() as net.AddressInfo).port
    expect(await SessionNetwork.reachable(`[::1]:${port}`)).toBe(true)
    server.close()
  })

  test("online: any answer means online; only total silence means offline", async () => {
    const up = (set: string[]) => async (t: string) => set.includes(t)
    expect(await SessionNetwork.online("down.example.com:443", up(["1.1.1.1:443"]), ["1.1.1.1:443", "8.8.8.8:443"])).toBe(true)
    expect(await SessionNetwork.online("down.example.com:443", up([]), ["1.1.1.1:443", "8.8.8.8:443"])).toBe(false)
    expect(await SessionNetwork.online("x:443", async () => { throw new Error("boom") }, ["y:443"])).toBe(false)
  })

  test("silent timeouts count as a possible outage, but are not called a broken connection", () => {
    const timeout = new SessionV1.APIError({
      message: "Provider response headers timed out after 300000ms",
      isRetryable: true,
      metadata: { code: "ProviderHeaderTimeoutError" },
    }).toObject()
    expect(SessionNetwork.offline(timeout)).toBe(true)
    expect(SessionNetwork.noResponse(timeout)).toBe(false)
    expect(SessionNetwork.noResponse(dnsFail())).toBe(true)
  })

  test("non-interactive runs wait 10 minutes by default, the screen 12 hours", () => {
    expect(SessionNetwork.maxWaitMs({ SENTE_NONINTERACTIVE: "1" })).toBe(10 * 60 * 1000)
    expect(SessionNetwork.maxWaitMs({})).toBe(12 * 60 * 60 * 1000)
    expect(SessionNetwork.maxWaitMs({ SENTE_NONINTERACTIVE: "1", SENTE_OFFLINE_WAIT_MS: "5000" })).toBe(5000)
  })

  test("one outage is measured across reruns, and a finished one is forgotten", () => {
    const key = "ses_outage_test"
    SessionNetwork.outageEnd(key)
    expect(SessionNetwork.outageStart(key, 1_000)).toBe(1_000)
    expect(SessionNetwork.outageStart(key, 60_000)).toBe(1_000)
    expect(SessionNetwork.outageStart(key, 60_000 + 3 * 60_000)).toBe(240_000)
    SessionNetwork.outageEnd(key)
    expect(SessionNetwork.outageStart(key, 500_000)).toBe(500_000)
    SessionNetwork.outageEnd(key)
  })

  it.live("an endpoint that is down while the network is up fails normally instead of waiting", () =>
    Effect.gen(function* () {
      const notes: string[] = []
      const step = yield* Schedule.toStepWithMetadata(
        SessionRetry.policy({
          provider: "test",
          parse,
          set: (info) => Effect.sync(() => void notes.push(info.message)),
          probe: (t) => SessionNetwork.online(t, async (x) => x === "1.1.1.1:443", ["1.1.1.1:443"]),
          offlineWaitMs: 60_000,
        }),
      )
      const exits = yield* Effect.forEach(Array.from({ length: SessionRetry.RETRY_MAX_RETRIES + 1 }), () =>
        Effect.exit(
          step(
            new SessionV1.APIError({
              message: "Cannot connect to API: ECONNREFUSED",
              isRetryable: true,
              responseHeaders: { "retry-after-ms": "0" },
              metadata: { url: "https://gateway.example.com/v1" },
            }).toObject(),
          ),
        ),
      )
      expect(notes.includes(SessionNetwork.waitingNote())).toBe(false)
      expect(exits.at(-1)?._tag).toBe("Failure")
    }),
  )

  it.live("a local model server that is down is not waited for", () =>
    Effect.gen(function* () {
      let probed = false
      const step = yield* Schedule.toStepWithMetadata(
        SessionRetry.policy({
          provider: "test",
          parse,
          set: () => Effect.void,
          probe: async () => ((probed = true), false),
          offlineWaitMs: 60_000,
        }),
      )
      yield* Effect.exit(
        step(
          new SessionV1.APIError({
            message: "Cannot connect to API: ECONNREFUSED",
            isRetryable: true,
            responseHeaders: { "retry-after-ms": "0" },
            metadata: { url: "http://localhost:11434/v1/chat/completions" },
          }).toObject(),
        ),
      )
      expect(probed).toBe(false)
    }),
  )

  it.live("an outage keeps its start across a rerun of the turn (auto-resume cannot stack waits)", () =>
    Effect.gen(function* () {
      const session = "ses_stack_test"
      SessionNetwork.outageEnd(session)
      const make = () =>
        Schedule.toStepWithMetadata(
          SessionRetry.policy({
            provider: "test",
            session,
            parse,
            set: () => Effect.void,
            probe: async () => false,
            probeIntervalMs: 5,
            offlineWaitMs: 40,
          }),
        )
      const first = yield* make()
      yield* first(dnsFail())
      // A fresh schedule (what auto-resume builds) does not get a fresh 40ms: it falls through at once.
      const notes: string[] = []
      const second = yield* Schedule.toStepWithMetadata(
        SessionRetry.policy({
          provider: "test",
          session,
          parse,
          set: (info) => Effect.sync(() => void notes.push(info.message)),
          probe: async () => false,
          probeIntervalMs: 5,
          offlineWaitMs: 40,
        }),
      )
      yield* Effect.exit(second(dnsFail()))
      expect(notes).toStrictEqual([SessionNetwork.unstableNote()])
      SessionNetwork.outageEnd(session)
    }),
  )

  it.live("resends after outages are capped so a flapping network cannot bill forever", () =>
    Effect.gen(function* () {
      let waits = 0
      const step = yield* Schedule.toStepWithMetadata(
        SessionRetry.policy({
          provider: "test",
          parse,
          set: (info) => Effect.sync(() => void (info.message === SessionNetwork.waitingNote() && waits++)),
          probe: (() => {
            let n = 0
            return async () => n++ % 2 === 1 // down at the check, back at the next probe
          })(),
          probeIntervalMs: 1,
          offlineWaitMs: 60_000,
        }),
      )
      for (let i = 0; i < SessionRetry.RETRY_MAX_OFFLINE_RESENDS + 1; i++) yield* Effect.exit(step(dnsFail()))
      expect(waits).toBe(SessionRetry.RETRY_MAX_OFFLINE_RESENDS)
    }),
  )
})
