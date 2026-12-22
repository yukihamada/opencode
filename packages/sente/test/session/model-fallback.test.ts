import { describe, expect, test } from "bun:test"
import { SessionV1 } from "@sente-ai/core/v1/session"
import { NamedError } from "@sente-ai/core/util/error"
import { Effect, Schedule } from "effect"
import { SessionModelFallback } from "../../src/session/model-fallback"
import { SessionRetry } from "../../src/session/retry"

// Text teai returned on 2026-10-31 when the Anthropic account behind claude-sonnet-5 ran dry.
const BLOCKED =
  "Generation did not complete: API error (503): Upstream provider for `anthropic/claude-sonnet-5` is blocked at the account level (upstream returned 400, typically an exhausted balance or a revoked key). The route reopens automatically once a background probe succeeds; other models on unaffected providers keep working.. Retry shortly."

const api = (data: Partial<{ statusCode: number; message: string; responseBody: string; isRetryable: boolean }>) =>
  new SessionV1.APIError({ message: "failed", isRetryable: false, ...data }).toObject()

describe("SessionModelFallback", () => {
  test("recognises teai's upstream account block in the message or the body", () => {
    expect(SessionModelFallback.blocked(api({ statusCode: 503, message: BLOCKED }))).toBe(true)
    expect(SessionModelFallback.blocked(api({ isRetryable: true, message: "x", responseBody: BLOCKED }))).toBe(true)
    expect(SessionModelFallback.blocked(new NamedError.Unknown({ message: BLOCKED }).toObject())).toBe(true)
  })

  test("ignores ordinary outages and empty errors", () => {
    expect(SessionModelFallback.blocked(api({ statusCode: 503, message: "Service Unavailable" }))).toBe(false)
    expect(SessionModelFallback.blocked(api({ message: "No upstream route is available right now" }))).toBe(false)
    expect(SessionModelFallback.blocked(undefined)).toBe(false)
  })

  test("the same model is not retried in-stream once blocked; other 503s still are", () => {
    expect(
      SessionRetry.retryable(api({ statusCode: 503, message: BLOCKED, isRetryable: true }), "teai"),
    ).toBeUndefined()
    expect(SessionRetry.retryable(api({ statusCode: 503, message: "Service Unavailable" }), "teai")).toBeDefined()
  })

  // Text teai returned on 2026-12-15 for openai/gpt-6.2-sol: every route refused for a reason that
  // does not pass in seconds, yet "Retry shortly" made each prompt wait ~64 s for 6 sure failures.
  const NO_ROUTE =
    "Generation did not complete: Same model openai/gpt-6.2-sol failed; no model substitution: openrouter attempt 1: API error (402): Upstream billing unavailable; groq attempt 2: API error (404): Upstream rejected the request: model not available at this provider. Retry shortly."

  test("every upstream route refusing (billing, key, model not offered) counts as blocked", () => {
    expect(SessionModelFallback.blocked(new NamedError.Unknown({ message: NO_ROUTE }).toObject())).toBe(true)
    expect(SessionModelFallback.blocked(api({ isRetryable: true, message: NO_ROUTE }))).toBe(true)
    expect(SessionRetry.retryable(new NamedError.Unknown({ message: NO_ROUTE }).toObject(), "teai")).toBeUndefined()
  })

  test("a route that may recover soon keeps the in-stream retry", () => {
    const mixed = NO_ROUTE.replace("API error (404)", "API error (503)")
    const unknown = "Generation did not complete: Same model x/y failed; no model substitution. Retry shortly."
    const single = "Generation did not complete: API error (404): Upstream rejected the request. Retry shortly."
    for (const message of [mixed, unknown, single]) {
      expect(SessionModelFallback.blocked(new NamedError.Unknown({ message }).toObject())).toBe(false)
      expect(SessionRetry.retryable(new NamedError.Unknown({ message }).toObject(), "teai")).toBeDefined()
    }
  })

  // Text teai returned on 2026-12-18 for anthropic/claude-sonnet-5.5. The session taking over an unfinished
  // run sent the same request 6 times in 66 s, got this every time, and ended without doing any work.
  const NOT_OFFERED =
    "Generation did not complete: API error (404): Upstream rejected the request: model not available at this provider. Retry shortly."

  test("a single route that does not offer the model counts as blocked", () => {
    // Shape seen in that run: the stream error arrives as JSON inside an UnknownError.
    const wrapped = JSON.stringify({ message: NOT_OFFERED, type: "upstream_error", code: "generation_failed" })
    for (const message of [NOT_OFFERED, wrapped]) {
      const error = new NamedError.Unknown({ message }).toObject()
      expect(SessionModelFallback.blocked(error)).toBe(true)
      expect(SessionModelFallback.switchable(error)).toBe(true)
      expect(SessionRetry.retryable(error, "teai")).toBeUndefined()
    }
    const passing = new NamedError.Unknown({ message: NOT_OFFERED.replace("(404)", "(503)") }).toObject()
    expect(SessionModelFallback.blocked(passing)).toBe(false)
    expect(SessionRetry.retryable(passing, "teai")).toBeDefined()
  })

  // Text teai returned on 2026-12-16 for an explore subagent on `cheap`: the same step was blocked six
  // times in a row over 2.6 min and the subagent then failed. On deepseek one resend got through.
  const OUTPUT_BLOCKED =
    "Generation did not complete: Provider output blocked: dangerous_output_pattern. Retry shortly."

  test("an output block gets one resend on the same model, then hands over to another model", async () => {
    // retry-after-ms: 0 keeps the schedule from sleeping; the block itself is in the message.
    const error = new SessionV1.APIError({
      message: OUTPUT_BLOCKED,
      isRetryable: true,
      responseHeaders: { "retry-after-ms": "0" },
    }).toObject()
    const attempts: number[] = []
    const step = await Effect.runPromise(
      Schedule.toStepWithMetadata(
        SessionRetry.policy({
          provider: "teai",
          parse: () => error,
          probe: async () => true,
          set: (info) => Effect.sync(() => void attempts.push(info.attempt)),
        }),
      ),
    )
    const next = () =>
      Effect.runPromise(
        step(error).pipe(
          Effect.as("retry"),
          Effect.orElseSucceed(() => "done"),
        ),
      )
    const outcomes = [await next(), await next()]
    expect(attempts).toEqual([1])
    expect(outcomes).toEqual(["retry", "done"])
    expect(SessionModelFallback.switchable(error)).toBe(true)
    expect(SessionModelFallback.blocked(error)).toBe(false)
    expect(SessionModelFallback.note("cheap", "anthropic/claude-sonnet-5", "ja", true)).toContain("フィルタ")
  })

  test("a cut-off stream is not an output block and keeps the ordinary retries", () => {
    const cut = new NamedError.Unknown({
      message: "Generation did not complete: Provider output blocked: incomplete_stream. Retry shortly.",
    }).toObject()
    expect(SessionModelFallback.switchable(cut)).toBe(false)
    expect(SessionRetry.retryable(cut, "teai")).toBeDefined()
  })

  // Body Ollama returned on 2026-12-22 for an agent model that had been removed.
  const OLLAMA_MISSING = JSON.stringify({
    error: { message: "model 'qwen3-coder:30b' not found", type: "not_found_error", param: null, code: null },
  })

  test("a model the server does not have, or a local model server that is down, counts as absent", () => {
    expect(
      SessionModelFallback.absent(
        api({ statusCode: 404, message: "model 'qwen3-coder:30b' not found", responseBody: OLLAMA_MISSING }),
      ),
    ).toBe(true)
    expect(
      SessionModelFallback.absent(
        api({ statusCode: 404, message: "The model `gpt-x` does not exist or you do not have access to it." }),
      ),
    ).toBe(true)
    const refused = (url: string) =>
      new SessionV1.APIError({
        message: "Cannot connect to API: Unable to connect. Is the computer able to access the url?",
        isRetryable: true,
        metadata: { url },
      }).toObject()
    expect(SessionModelFallback.absent(refused("http://127.0.0.1:11438/v1/chat/completions"))).toBe(true)
    expect(SessionModelFallback.absent(refused("http://192.168.1.20:11434/v1/chat/completions"))).toBe(true)
  })

  test("other 404s, a remote server that cannot be reached and empty errors are not absent", () => {
    expect(SessionModelFallback.absent(api({ statusCode: 404, message: "Not Found" }))).toBe(false)
    expect(SessionModelFallback.absent(api({ statusCode: 500, message: "model 'x' not found" }))).toBe(false)
    expect(
      SessionModelFallback.absent(
        new SessionV1.APIError({
          message: "Cannot connect to API: Unable to connect.",
          isRetryable: true,
          metadata: { url: "https://api.teai.io/v1/chat/completions" },
        }).toObject(),
      ),
    ).toBe(false)
    expect(SessionModelFallback.absent(undefined)).toBe(false)
    // Not a block: the model the user picked keeps its error (the caller only uses absent() on fallbacks).
    expect(SessionModelFallback.switchable(api({ statusCode: 404, responseBody: OLLAMA_MISSING }))).toBe(false)
  })

  test("family is the vendor prefix", () => {
    expect(SessionModelFallback.family("anthropic/claude-sonnet-5")).toBe("anthropic")
    expect(SessionModelFallback.family("z-ai/glm-5.3-flash")).toBe("z-ai")
    expect(SessionModelFallback.family("glm")).toBe("glm")
  })

  test("candidates come from the user's own settings, env first, without duplicates", () => {
    const cfg = {
      model: "teai/anthropic/claude-sonnet-5",
      small_model: "teai/openai/gpt-6-luna",
      agent: {
        general: { model: "teai/deepseek/deepseek-v4.1-flash-1017" },
        explore: { model: "teai/openai/gpt-6-luna" },
        build: {},
        bad: { model: "no-slash" },
      },
    }
    expect(SessionModelFallback.candidates(cfg, { SENTE_FALLBACK_MODELS: " teai/z-ai/glm-5.3-flash ,," })).toEqual([
      { providerID: "teai", modelID: "z-ai/glm-5.3-flash" },
      { providerID: "teai", modelID: "openai/gpt-6-luna" },
      { providerID: "teai", modelID: "deepseek/deepseek-v4.1-flash-1017" },
      { providerID: "teai", modelID: "anthropic/claude-sonnet-5" },
    ])
    expect(SessionModelFallback.candidates({}, {})).toEqual([])
  })

  test("status note is localised", () => {
    expect(SessionModelFallback.note("a/x", "b/y", "ja")).toContain("b/y に切り替えて")
    expect(SessionModelFallback.note("a/x", "b/y", "en")).toBe("a/x is unavailable upstream; continuing with b/y")
  })
})
