import { describe, expect, test } from "bun:test"
import { LLMAISDK } from "@/session/llm/ai-sdk"

describe("LLMAISDK.stepTiming", () => {
  test("splits a slow step into header wait, first output and total", () => {
    // runs/20261207: the first teai/auto step took 120s before its only tool call.
    const timing = LLMAISDK.stepTiming(1_000)
    expect(timing({ type: "start" }, 1_000)).toBeUndefined()
    expect(timing({ type: "start-step" }, 1_400)).toBeUndefined()
    expect(timing({ type: "tool-input-start" }, 121_000)).toBeUndefined()
    expect(timing({ type: "tool-call" }, 121_200)).toBeUndefined()
    expect(timing({ type: "finish-step", response: { modelId: "qwen/qwen3.7-flash" } }, 121_300)).toEqual({
      headersMs: 400,
      firstOutputMs: 120_000,
      totalMs: 120_300,
      responseModel: "qwen/qwen3.7-flash",
    })
    expect(120_000 > LLMAISDK.SLOW_FIRST_OUTPUT_MS).toBe(true)
  })

  test("measures the next step from the previous finish", () => {
    const timing = LLMAISDK.stepTiming(0)
    timing({ type: "start-step" }, 10)
    timing({ type: "text-delta" }, 20)
    timing({ type: "finish-step" }, 30)
    timing({ type: "start-step" }, 35)
    timing({ type: "reasoning-start" }, 90)
    expect(timing({ type: "finish-step" }, 100)).toEqual({
      headersMs: 5,
      firstOutputMs: 60,
      totalMs: 70,
      responseModel: undefined,
    })
  })

  test("leaves first output empty when a step produced nothing", () => {
    const timing = LLMAISDK.stepTiming(0)
    timing({ type: "start-step" }, 50)
    expect(timing({ type: "finish-step" }, 80)).toEqual({
      headersMs: 50,
      firstOutputMs: undefined,
      totalMs: 80,
      responseModel: undefined,
    })
  })
})
