import type { NamedError } from "@sente-ai/core/util/error"
import { SessionV1 } from "@sente-ai/core/v1/session"
import { Cause, Clock, Duration, Effect, Schedule } from "effect"
import { MessageV2 } from "./message-v2"
import { iife } from "@/util/iife"
import { isRecord } from "@/util/record"
import { ProviderQuota } from "@/provider/quota"
import { SessionModelFallback } from "./model-fallback"
import { SessionNetwork } from "./network"

export type Err = ReturnType<NamedError["toObject"]>

export const GO_UPSELL_MESSAGE = "Free usage exceeded, subscribe to Go"
export const GO_UPSELL_URL = "https://teai.io/sente/go"
export type RetryReason = "free_tier_limit" | "account_rate_limit" | (string & {})

export type Retryable = {
  message: string
  action?: {
    reason: RetryReason
    provider: string
    title: string
    message: string
    label: string
    link?: string
  }
}

export const RETRY_INITIAL_DELAY = 2000
export const RETRY_BACKOFF_FACTOR = 2
export const RETRY_JITTER_FACTOR = 0.25
export const RETRY_MAX_DELAY_NO_HEADERS = 30_000 // 30 seconds
export const RETRY_MAX_DELAY = 2_147_483_647 // max 32-bit signed integer for setTimeout
export const RETRY_MAX_RETRIES = 5
/** Resends of the same request after teai blocked the model's output (see SessionModelFallback.outputBlocked). */
export const RETRY_MAX_OUTPUT_BLOCKS = 1

const RETRYABLE_MESSAGE_PATTERNS = [
  /429|500|502|503|504|524/i,
  /rate increased too quickly|rate limit|rate-limit|rate_limit|too many requests/i,
  /overloaded|service unavailable|service_unavailable|service-unavailable|internal error|internal_error|internal server error|server error|server_error|server-error|provider returned error|provider_returned_error|provider-returned-error/i,
  /terminated|fetch failed|failed to fetch|network[-_\s]error|upstream connect|connection error|connection refused|connection lost|socket connection was closed|socket hang up|reset before headers|getaddrinfo|enotfound|eai_again|econnrefused|econnreset|etimedout/i,
  /^timeout$|\b(?:request|response|connection|network|stream|read) (?:timeout|timed out|time out)\b/i,
  /try your request again|retry your request|resource exhausted|resource_exhausted/i,
  /\btry again (?:later|in\b)|\b(?:currently|temporarily) at capacity\b/i,
  // teai のストリームが途中で失敗したときの文面。以前はどのパターンにも当たらず、
  // 再送すれば成功する一時障害なのに「再試行しないエラー」として打ち切られていた。
  // サーバ側が実際の理由を埋め込むので、その中身に上のパターンが含まれる場合も
  // ここで拾える(例: "Generation did not complete: API error (503): ...")。
  /generation did not complete|generation_failed|generation_capacity_full/i,
  /concurrent generation limit/i,
]

function cap(ms: number) {
  return Math.min(ms, RETRY_MAX_DELAY)
}

export function delay(attempt: number, error?: SessionV1.APIError, random = Math.random()) {
  if (error) {
    const headers = error.data.responseHeaders
    if (headers) {
      const retryAfterMs = headers["retry-after-ms"]
      if (retryAfterMs) {
        const parsedMs = retryHint(retryAfterMs)
        if (parsedMs !== undefined) {
          return cap(Math.ceil(parsedMs))
        }
      }

      const retryAfter = headers["retry-after"]
      if (retryAfter) {
        const parsedSeconds = retryHint(retryAfter)
        if (parsedSeconds !== undefined) {
          // convert seconds to milliseconds
          return cap(Math.ceil(parsedSeconds * 1000))
        }
        // HTTP dates start with a weekday; Date.parse also accepts invalid hints such as "-9999".
        if (/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)/i.test(retryAfter.trim())) {
          const parsed = Date.parse(retryAfter) - Date.now()
          if (Number.isFinite(parsed) && parsed > 0) {
            return cap(Math.ceil(parsed))
          }
        }
      }
    }
  }

  return cap(Math.min(exponential(attempt, random), RETRY_MAX_DELAY_NO_HEADERS))
}

function retryHint(value: string) {
  if (!/^\d+(?:\.\d+)?$/.test(value.trim())) return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function exponential(attempt: number, random: number) {
  const base = RETRY_INITIAL_DELAY * Math.pow(RETRY_BACKOFF_FACTOR, attempt - 1)
  return Math.ceil(base + base * RETRY_JITTER_FACTOR * random)
}

export function retryable(error: Err, provider: string) {
  // context overflow errors should not be retried
  if (SessionV1.ContextOverflowError.isInstance(error)) return undefined
  // 上流アカウント遮断(残高切れ・鍵失効)は数分〜数時間直らない。同じモデルへ再送せず、
  // 呼び出し側(SessionPrompt)の別モデル切替に任せる。
  if (SessionModelFallback.blocked(error as SessionV1.Assistant["error"])) return undefined
  if (SessionV1.APIError.isInstance(error)) {
    const status = error.data.statusCode
    // 402(上限到達/残高不足)は同じ窓の中では再送しても必ず 402。本文の数値
    // (例: "500 of 100 credits")が 5xx パターンに誤マッチして再送連打しないよう、先に止める。
    if (
      ProviderQuota.detect({ statusCode: status, responseBody: error.data.responseBody, message: error.data.message })
    )
      return undefined
    // 5xx errors are transient server failures and should always be retried,
    // even when the provider SDK doesn't explicitly mark them as retryable.
    if (
      !error.data.isRetryable &&
      !(status !== undefined && status >= 500) &&
      !matchesRetryableMessage(error.data.message) &&
      !matchesRetryableMessage(error.data.responseBody)
    )
      return undefined
    if (error.data.responseBody?.includes("FreeUsageLimitError")) {
      return {
        message: GO_UPSELL_MESSAGE,
        action: {
          reason: "free_tier_limit",
          provider,
          title: "Free limit reached",
          message: "Subscribe to OpenCode Go for reliable access to the best open-source models for $10/month.",
          label: "subscribe",
          link: GO_UPSELL_URL,
        },
      }
    }
    if (error.data.responseBody?.includes("GoUsageLimitError")) {
      const body = parseJSON(error.data.responseBody)
      const workspace = str(body?.metadata?.workspace)
      const limitName = str(body?.metadata?.limitName)
      const retryAfter = num(error.data.responseHeaders?.["retry-after"])
      const resetIn = iife(() => {
        if (retryAfter === undefined) return ""
        const seconds = Math.max(0, Math.ceil(retryAfter))
        const days = Math.floor(seconds / 86_400)
        const hours = Math.floor((seconds % 86_400) / 3_600)
        const minutes = Math.ceil((seconds % 3_600) / 60)
        const unit = (value: number, name: string) => `${value} ${name}${value === 1 ? "" : "s"}`

        if (days > 0) return hours > 0 ? `${unit(days, "day")} ${unit(hours, "hour")}` : unit(days, "day")
        if (hours > 0) return minutes > 0 ? `${unit(hours, "hour")} ${unit(minutes, "minute")}` : unit(hours, "hour")
        return minutes > 0 ? unit(minutes, "minute") : "less than a minute"
      })

      const message = `${limitName ? `${limitName} usage limit` : "Usage limit"} reached. It will reset in ${resetIn}. To continue using this model now, enable usage from your available balance`

      const link = `https://teai.io/sente/workspace/${workspace}/go`
      return {
        message: `${message} - ${link}`,
        action: {
          reason: "account_rate_limit",
          provider,
          title: "Go limit reached",
          message,
          label: "open settings",
          link,
        },
      }
    }
    return { message: error.data.message.includes("Overloaded") ? "Provider is overloaded" : error.data.message }
  }

  const message = isRecord(error.data) ? error.data.message : undefined
  if (typeof message !== "string") return undefined
  const lower = message.toLowerCase()
  if (lower.includes("too_many_requests")) return { message: "Too Many Requests" }
  if (lower.includes("exhausted") || lower.includes("unavailable")) return { message: "Provider is overloaded" }
  if (matchesRetryableMessage(message)) return { message }
  return undefined
}

function matchesRetryableMessage(value: unknown) {
  return typeof value === "string" && RETRYABLE_MESSAGE_PATTERNS.some((pattern) => pattern.test(value))
}

function str(value: unknown) {
  if (value === undefined || value === null) return ""
  return String(value)
}

function num(value: unknown) {
  const parsed = Number.parseFloat(str(value))
  if (Number.isNaN(parsed)) return undefined
  return parsed
}

function parseJSON(value: unknown) {
  return iife(() => {
    try {
      if (typeof value !== "string") return undefined
      return JSON.parse(value)
    } catch {
      return undefined
    }
  })
}

/** Requests sent after waiting out an outage, per run. Bounds the cost when the network keeps flapping mid-answer. */
export const RETRY_MAX_OFFLINE_RESENDS = 30

export function policy(opts: {
  provider: string
  parse: (error: unknown) => Err
  set: (input: { attempt: number; message: string; action?: Retryable["action"]; next: number }) => Effect.Effect<void>
  /** Model endpoint; used when the error does not say which URL failed. */
  url?: string
  /** Session the request belongs to: one outage is measured across reruns of the turn. */
  session?: string
  /** Overrides for tests. `probe` answers "is the network up?" for an endpoint (default: it or any anchor answers). */
  probe?: (target: string) => Promise<boolean>
  offlineWaitMs?: number
  probeIntervalMs?: number
}) {
  const probe = (target: string, dns: boolean) =>
    opts.probe ? opts.probe(target) : SessionNetwork.online(target, undefined, SessionNetwork.anchors(process.env, dns))
  const interval = opts.probeIntervalMs ?? SessionNetwork.PROBE_INTERVAL_MS
  return Schedule.fromStepWithMetadata(
    Effect.sync(() => {
      // Per run of the request: tries that count against RETRY_MAX_RETRIES, and requests resent
      // after an outage. Waiting for the network does not use up tries.
      let tries = 0
      let outputBlocks = 0
      let localResends = 0
      const resends = (now: number) => (opts.session ? SessionNetwork.resendCount(opts.session, now) : localResends)
      const resent = (now: number) => (opts.session ? SessionNetwork.resent(opts.session, now) : ++localResends)
      // Outage start when no session key is given (the session map covers reruns otherwise).
      let localSince: number | undefined
      const outageStart = (now: number) =>
        opts.session ? SessionNetwork.outageStart(opts.session, now) : (localSince ??= now)
      const outageEnd = () => {
        localSince = undefined
        SessionNetwork.outageEnd(opts.session)
      }
      return (meta: Schedule.InputMetadata<unknown>) => {
        const error = opts.parse(meta.input)
        const retry = retryable(error, opts.provider)
        // Past the resend budget, stop here so the caller hands the turn to another model family.
        if (
          SessionModelFallback.outputBlocked(error as SessionV1.Assistant["error"]) &&
          ++outputBlocks > RETRY_MAX_OUTPUT_BLOCKS
        )
          return Cause.done(meta.attempt)
        const limit = opts.offlineWaitMs ?? SessionNetwork.maxWaitMs()
        const data = isRecord(error.data) ? error.data : {}
        const failed = isRecord(data.metadata) && typeof data.metadata.url === "string" ? data.metadata.url : undefined
        const where = { url: failed || opts.url, message: typeof data.message === "string" ? data.message : undefined }
        const target = SessionNetwork.probeHost(where)
        const dns = SessionNetwork.dnsFailure(error)
        const lost =
          limit > 0 &&
          resends(Date.now()) < RETRY_MAX_OFFLINE_RESENDS &&
          SessionNetwork.offline(error) &&
          SessionNetwork.waitable(where)
        if (!retry && !lost) return Cause.done(meta.attempt)
        return Effect.gen(function* () {
          if (lost) {
            // Wait only when nothing answers, not the endpoint nor the independent anchors. If the
            // network is up, this endpoint itself is down or misconfigured: an ordinary failure with
            // the ordinary budget, so it ends instead of waiting.
            if (!(yield* Effect.promise(() => probe(target, dns)))) {
              const start = yield* Clock.currentTimeMillis
              const since = outageStart(start)
              if (start - since < limit) {
                yield* opts.set({ attempt: tries + 1, message: SessionNetwork.waitingNote(), next: start })
                while (true) {
                  yield* Effect.sleep(Duration.millis(interval))
                  if (yield* Effect.promise(() => probe(target, dns))) {
                    outageEnd()
                    break
                  }
                  const now = yield* Clock.currentTimeMillis
                  outageStart(now)
                  if (now - since >= limit) break
                }
                resent(Date.now()) // same clock as the resends() check above
                return [meta.attempt, Duration.zero] as [number, Duration.Duration]
              }
            } else {
              outageEnd()
            }
          }
          if (!retry) return yield* Cause.done(meta.attempt)
          tries++
          if (tries > RETRY_MAX_RETRIES) return yield* Cause.done(meta.attempt)
          const wait = delay(tries, SessionV1.APIError.isInstance(error) ? error : undefined)
          const now = yield* Clock.currentTimeMillis
          yield* opts.set({
            attempt: tries,
            message: SessionNetwork.noResponse(error) ? SessionNetwork.unstableNote() : retry.message,
            action: retry.action,
            next: now + wait,
          })
          return [meta.attempt, Duration.millis(wait)] as [number, Duration.Duration]
        })
      }
    }),
  )
}

export * as SessionRetry from "./retry"
