export * as SessionModelFallback from "./model-fallback"

import type { SessionV1 } from "@sente-ai/core/v1/session"
import { isRecord } from "@/util/record"
import { SessionNetwork } from "./network"

/**
 * Switching to another model when the upstream of the current one is blocked.
 *
 * teai answers 503 "Upstream provider for `X` is blocked at the account level" when the
 * provider behind X has run out of balance or lost its key. The route only reopens after
 * a background probe succeeds (minutes or hours), so waiting and retrying the same model
 * fails every time. On 2026-10-29〜31 this stopped many sessions: each one retried the
 * blocked model about 30 times and then gave up, while other models answered normally.
 *
 * Instead, keep the turn going on a model from a different family that the user already
 * configured (their own choices, never a hard-coded list), and say so in the status line.
 */

const BLOCKED = /blocked at the account level/i

/** Whether the error says the model's upstream account is blocked (balance or key), not a passing outage. */
export function blocked(error: SessionV1.Assistant["error"] | undefined): boolean {
  return texts(error).some((value) => BLOCKED.test(value) || noRoute(value))
}

/**
 * teai also answers "Same model X failed; no model substitution: <provider> attempt 1: API error (402): …;
 * <provider> attempt 2: API error (404): … model not available …. Retry shortly." once it has tried every
 * route for X. When each attempt was refused for billing, key or "model not offered", waiting does not
 * help either: on 2026-12-15 each prompt to openai/gpt-6.2-sol waited about 64 s for 6 sure failures.
 * With a single route the prefix is missing: "API error (404): Upstream rejected the request: model not
 * available at this provider." On 2026-12-18 a session on anthropic/claude-sonnet-5.5 got that 6 times in
 * 66 s and ended without doing any work. A 404 without that wording is not specific enough to switch.
 * Any other status in the list (429, 5xx, …) may pass, so the in-stream retry stays.
 */
function noRoute(value: string) {
  if (!/no model substitution|model not available at this provider/i.test(value)) return false
  const codes = [...value.matchAll(/API error \((\d{3})\)/gi)].map((match) => Number(match[1]))
  return codes.length > 0 && codes.every((code) => [401, 402, 403, 404].includes(code))
}

/**
 * teai answers "Provider output blocked: dangerous_output_pattern. Retry shortly." when its filter rejects
 * what the model wrote. A resend sometimes passes (deepseek on 2026-12-16 got through after one or two), but
 * the same request to the same model usually writes the same thing: an explore subagent on `cheap` was
 * blocked six times in a row over 2.6 min and then failed. So the retry policy resends once
 * (RETRY_MAX_OUTPUT_BLOCKS) and then the turn moves to another family like a blocked account.
 * "incomplete_stream" is a cut-off stream, not a judgement on the output, and keeps the ordinary retries.
 */
const OUTPUT_BLOCKED = /provider output blocked: dangerous_output_pattern/i

export function outputBlocked(error: SessionV1.Assistant["error"] | undefined): boolean {
  return texts(error).some((value) => OUTPUT_BLOCKED.test(value))
}

/** Whether the turn should continue on a model from another family instead of failing or waiting. */
export function switchable(error: SessionV1.Assistant["error"] | undefined): boolean {
  return blocked(error) || outputBlocked(error)
}

/**
 * Whether the model is simply not there: the server does not have it (404 "model 'X' not found", OpenAI's
 * "model_not_found") or the model server on this machine or LAN is not running. On 2026-12-22 the daily run
 * fell through four blocked teai models to `ollama/qwen3-coder:30b`, an agent model that had been removed from
 * Ollama, and the turn ended there with teai/auto and an installed local model still untried. The next
 * candidate, qwen-local on 127.0.0.1:11438, was not running either. Neither comes back by waiting.
 * The caller only switches on this while already on a fallback candidate: for a model the user picked, the
 * error is theirs to see, and moving a local model's turn to a cloud model would send it off the machine.
 */
const MISSING = /\bmodel\b.{0,200}\b(?:not found|does not exist)|model_not_found/is

export function absent(error: SessionV1.Assistant["error"] | undefined): boolean {
  const data = (error as { data?: Record<string, unknown> } | undefined)?.data
  if (!data) return false
  if (data.statusCode === 404) return texts(error).some((value) => MISSING.test(value))
  const url = isRecord(data.metadata) ? data.metadata.url : undefined
  if (typeof url !== "string" || !SessionNetwork.noResponse(error)) return false
  const host = SessionNetwork.probeHost({ url }, {})
  return SessionNetwork.loopback(host) || SessionNetwork.privateHost(host)
}

function texts(error: SessionV1.Assistant["error"] | undefined) {
  const data = (error as { data?: Record<string, unknown> } | undefined)?.data
  if (!data) return []
  return [data.message, data.responseBody].filter((value): value is string => typeof value === "string")
}

/** Model family = the vendor prefix of the model id ("anthropic/claude-sonnet-5" → "anthropic"). */
export function family(modelID: string): string {
  const slash = modelID.indexOf("/")
  return (slash === -1 ? modelID : modelID.slice(0, slash)).toLowerCase()
}

type Ref = { providerID: string; modelID: string }

function parse(value: unknown): Ref | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  const slash = trimmed.indexOf("/")
  if (slash <= 0 || slash === trimmed.length - 1) return undefined
  return { providerID: trimmed.slice(0, slash), modelID: trimmed.slice(slash + 1) }
}

/**
 * Models to try, in order: `SENTE_FALLBACK_MODELS` (comma separated, "provider/model"),
 * then the configured small model, agent models and main model. Duplicates removed.
 * The caller still filters by the resolved model's family.
 */
export function candidates(
  cfg: { model?: string; small_model?: string; agent?: Record<string, { model?: string } | undefined> },
  env: Record<string, string | undefined> = process.env,
): Ref[] {
  const raw = [
    ...(env.SENTE_FALLBACK_MODELS ?? "").split(","),
    cfg.small_model,
    ...Object.values(cfg.agent ?? {}).map((agent) => agent?.model),
    cfg.model,
  ]
  const seen = new Set<string>()
  const out: Ref[] = []
  for (const value of raw) {
    const ref = parse(value)
    if (!ref) continue
    const key = `${ref.providerID}/${ref.modelID}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(ref)
  }
  return out
}

export function note(from: string, to: string, lang: "ja" | "en", output = false): string {
  if (output)
    return lang === "ja"
      ? `${from} の出力が提供元のフィルタで止められたため ${to} に切り替えて続けます`
      : `${from}'s output was blocked by the provider's filter; continuing with ${to}`
  return lang === "ja"
    ? `${from} の提供元が停止中のため ${to} に切り替えて続けます`
    : `${from} is unavailable upstream; continuing with ${to}`
}
