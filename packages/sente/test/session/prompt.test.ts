import { ConfigV1 } from "@sente-ai/core/v1/config/config"
import { SessionV1 } from "@sente-ai/core/v1/session"
import { Database } from "@sente-ai/core/database/database"
import { LayerNode } from "@sente-ai/core/effect/layer-node"
import { SessionProjector } from "@sente-ai/core/session/projector"
import { eq } from "drizzle-orm"
import { EventV2Bridge } from "@/event-v2-bridge"
import { expect } from "bun:test"
import { Cause, Deferred, Duration, Effect, Exit, Fiber, Layer } from "effect"
import path from "path"
import { fileURLToPath, pathToFileURL } from "url"
import { NamedError } from "@sente-ai/core/util/error"
import { Agent as AgentSvc } from "../../src/agent/agent"
import { BackgroundJob } from "@/background/job"
import { Command } from "../../src/command"
import { Config } from "@/config/config"
import { LSP } from "@/lsp/lsp"
import { MCP } from "../../src/mcp"
import { Permission } from "../../src/permission"
import { Plugin } from "../../src/plugin"
import { Provider as ProviderSvc } from "@/provider/provider"
import { Env } from "../../src/env"
import { Git } from "../../src/git"
import { Image } from "../../src/image/image"

import { Question } from "../../src/question"
import { Todo } from "../../src/session/todo"
import { Session } from "@/session/session"
import { SessionMessageTable } from "@sente-ai/core/session/sql"
import { LLM } from "../../src/session/llm"
import { MessageV2 } from "../../src/session/message-v2"
import { FSUtil } from "@sente-ai/core/fs-util"
import { SessionCompaction } from "../../src/session/compaction"
import { SessionSummary } from "../../src/session/summary"
import { Instruction } from "../../src/session/instruction"
import { SessionProcessor } from "../../src/session/processor"
import { SessionPrompt } from "../../src/session/prompt"
import { SessionOutputLimit } from "../../src/session/output-limit"
import { SessionGoal } from "../../src/session/goal"
import { SessionRevert } from "../../src/session/revert"
import { SessionRunState } from "../../src/session/run-state"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { SessionStatus } from "../../src/session/status"
import { SessionV2 } from "@sente-ai/core/session"
import { SessionExecution } from "@sente-ai/core/session/execution"
import { Skill } from "../../src/skill"
import { SystemPrompt } from "../../src/session/system"
import { Shell } from "@sente-ai/core/shell"
import { Snapshot } from "../../src/snapshot"
import { ToolRegistry } from "@/tool/registry"
import { Truncate } from "@/tool/truncate"
import { CrossSpawnSpawner } from "@sente-ai/core/cross-spawn-spawner"
import { Ripgrep } from "@sente-ai/core/ripgrep"
import { Format } from "../../src/format"
import { TestInstance } from "../fixture/fixture"
import { awaitWithTimeout, pollWithTimeout, testEffect } from "../lib/effect"
import { httpError, raw, reply, TestLLMServer } from "../lib/llm-server"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { ProviderV2 } from "@sente-ai/core/provider"
import { ModelV2 } from "@sente-ai/core/model"
import { LocationServiceMap, locationServiceMapLayer } from "@sente-ai/core/location-services"

const summary = Layer.succeed(
  SessionSummary.Service,
  SessionSummary.Service.of({
    summarize: () => Effect.void,
    diff: () => Effect.succeed([]),
    computeDiff: () => Effect.succeed([]),
  }),
)

const ref = {
  providerID: ProviderV2.ID.make("test"),
  modelID: ModelV2.ID.make("test-model"),
}

function withSh<A, E, R>(fx: () => Effect.Effect<A, E, R>) {
  return Effect.acquireUseRelease(
    Effect.sync(() => {
      const prev = process.env.SHELL
      process.env.SHELL = "/bin/sh"
      Shell.preferred.reset()
      return prev
    }),
    () => fx(),
    (prev) =>
      Effect.sync(() => {
        if (prev === undefined) delete process.env.SHELL
        else process.env.SHELL = prev
        Shell.preferred.reset()
      }),
  )
}

function toolPart(parts: SessionV1.Part[]) {
  return parts.find((part): part is SessionV1.ToolPart => part.type === "tool")
}

type CompletedToolPart = SessionV1.ToolPart & { state: SessionV1.ToolStateCompleted }
type ErrorToolPart = SessionV1.ToolPart & { state: SessionV1.ToolStateError }

function completedTool(parts: SessionV1.Part[]) {
  const part = toolPart(parts)
  expect(part?.state.status).toBe("completed")
  return part?.state.status === "completed" ? (part as CompletedToolPart) : undefined
}

function errorTool(parts: SessionV1.Part[]) {
  const part = toolPart(parts)
  expect(part?.state.status).toBe("error")
  return part?.state.status === "error" ? (part as ErrorToolPart) : undefined
}

function makeMcp(instructions: MCP.ServerInstructions[] = []) {
  return Layer.succeed(
    MCP.Service,
    MCP.Service.of({
      init: () => Effect.void,
      status: () => Effect.succeed({}),
      clients: () => Effect.succeed({}),
      instructions: () => Effect.succeed(instructions),
      tools: () => Effect.succeed({}),
      prompts: () => Effect.succeed({}),
      resources: () => Effect.succeed({}),
      resourceTemplates: () => Effect.succeed({}),
      add: () => Effect.succeed({ status: { status: "disabled" as const } }),
      connect: () => Effect.void,
      disconnect: () => Effect.void,
      getPrompt: () => Effect.succeed(undefined),
      readResource: () => Effect.succeed(undefined),
      startAuth: () => Effect.die("unexpected MCP auth in prompt-effect tests"),
      authenticate: () => Effect.die("unexpected MCP auth in prompt-effect tests"),
      finishAuth: () => Effect.die("unexpected MCP auth in prompt-effect tests"),
      removeAuth: () => Effect.void,
      supportsOAuth: () => Effect.succeed(false),
      hasStoredTokens: () => Effect.succeed(false),
      getAuthStatus: () => Effect.succeed("not_authenticated" as const),
    }),
  )
}

const lsp = Layer.succeed(
  LSP.Service,
  LSP.Service.of({
    init: () => Effect.void,
    status: () => Effect.succeed([]),
    hasClients: () => Effect.succeed(false),
    touchFile: () => Effect.void,
    diagnostics: () => Effect.succeed({}),
    hover: () => Effect.succeed(undefined),
    definition: () => Effect.succeed([]),
    references: () => Effect.succeed([]),
    implementation: () => Effect.succeed([]),
    documentSymbol: () => Effect.succeed([]),
    workspaceSymbol: () => Effect.succeed([]),
    prepareCallHierarchy: () => Effect.succeed([]),
    incomingCalls: () => Effect.succeed([]),
    outgoingCalls: () => Effect.succeed([]),
  }),
)

const processorCreateStarted: Array<() => void> = []
const blockingProcessor = Layer.succeed(
  SessionProcessor.Service,
  SessionProcessor.Service.of({
    create: () => Effect.sync(() => processorCreateStarted.shift()?.()).pipe(Effect.andThen(Effect.never)),
  }),
)

const runtimeFlags = RuntimeFlags.layer({ experimentalEventSystem: true })

const testLLMServerNode = LayerNode.make({ service: TestLLMServer, layer: TestLLMServer.layer, deps: [] })

const promptRoot = LayerNode.group([
  SessionPrompt.node,
  Session.node,
  SessionProjector.node,
  MessageV2.node,
  Snapshot.node,
  LLM.node,
  Env.node,
  AgentSvc.node,
  Command.node,
  Permission.node,
  Plugin.node,
  Config.node,
  ProviderSvc.node,
  LSP.node,
  MCP.node,
  FSUtil.node,
  BackgroundJob.node,
  SessionStatus.node,
  SessionRunState.node,
  Database.node,
  EventV2Bridge.node,
  Question.node,
  Todo.node,
  ToolRegistry.node,
  Skill.node,
  Git.node,
  Ripgrep.node,
  Format.node,
  Truncate.node,
  SessionProcessor.node,
  Image.node,
  SessionCompaction.node,
  SessionRevert.node,
  Instruction.node,
  SystemPrompt.node,
  CrossSpawnSpawner.node,
  RuntimeFlags.node,
])

function makePrompt(input?: { mcpInstructions?: MCP.ServerInstructions[]; processor?: "blocking" }) {
  const replacements = [
    [SessionSummary.node, summary],
    [LSP.node, lsp],
    [MCP.node, makeMcp(input?.mcpInstructions)],
    [RuntimeFlags.node, runtimeFlags],
  ] as const
  if (input?.processor === "blocking") {
    return LayerNode.compile(promptRoot, [...replacements, [SessionProcessor.node, blockingProcessor]])
  }
  return LayerNode.compile(promptRoot, replacements)
}

function makeHttp(input?: { mcpInstructions?: MCP.ServerInstructions[]; processor?: "blocking" }) {
  const root = LayerNode.group([promptRoot, testLLMServerNode])
  const replacements = [
    [SessionSummary.node, summary],
    [LSP.node, lsp],
    [MCP.node, makeMcp(input?.mcpInstructions)],
    [RuntimeFlags.node, runtimeFlags],
  ] as const
  if (input?.processor === "blocking") {
    return LayerNode.compile(root, [...replacements, [SessionProcessor.node, blockingProcessor]])
  }
  return LayerNode.compile(root, replacements)
}

function makeHttpNoLLMServer(input?: { mcpInstructions?: MCP.ServerInstructions[]; processor?: "blocking" }) {
  return makePrompt(input)
}

const it = testEffect(makeHttp())
const noLLMServer = testEffect(makeHttpNoLLMServer())
const raceNoLLMServer = testEffect(makeHttpNoLLMServer({ processor: "blocking" }))
const withMcpInstructions = testEffect(
  makeHttp({
    mcpInstructions: [
      {
        name: "guide-server",
        instructions: "Use lookup before mutate.",
        tools: ["guide-server_lookup"],
      },
    ],
  }),
)
const unix = process.platform !== "win32" ? it.instance : it.instance.skip
const unixNoLLMServer = process.platform !== "win32" ? noLLMServer.instance : noLLMServer.instance.skip

// Config that registers a custom "test" provider with a "test-model" model
// so provider model lookup succeeds inside the loop.
const cfg = {
  provider: {
    test: {
      name: "Test",
      id: "test",
      env: [],
      npm: "@ai-sdk/openai-compatible",
      models: {
        "test-model": {
          id: "test-model",
          name: "Test Model",
          attachment: false,
          reasoning: false,
          temperature: false,
          tool_call: true,
          release_date: "2025-01-01",
          limit: { context: 100000, output: 10000 },
          cost: { input: 0, output: 0 },
          options: {},
        },
      },
      options: {
        apiKey: "test-key",
        baseURL: "http://localhost:1/v1",
      },
    },
  },
}

function providerCfg(url: string, limit = cfg.provider.test.models["test-model"].limit) {
  return {
    ...cfg,
    provider: {
      ...cfg.provider,
      test: {
        ...cfg.provider.test,
        models: {
          "test-model": { ...cfg.provider.test.models["test-model"], limit },
        },
        options: {
          ...cfg.provider.test.options,
          baseURL: url,
        },
      },
    },
  }
}

const writeText = Effect.fn("test.writeText")(function* (file: string, text: string) {
  const fs = yield* FSUtil.Service
  yield* fs.writeWithDirs(file, text)
})

const writeConfig = Effect.fn("test.writeConfig")(function* (dir: string, config: Partial<ConfigV1.Info>) {
  yield* writeText(
    path.join(dir, "sente.json"),
    JSON.stringify({ $schema: "https://teai.io/sente/config.json", ...config }),
  )
})

const useServerConfig = Effect.fn("test.useServerConfig")(function* (config: (url: string) => Partial<ConfigV1.Info>) {
  const { directory: dir } = yield* TestInstance
  const llm = yield* TestLLMServer
  yield* writeConfig(dir, config(llm.url))
  return { dir, llm }
})

// Wait for a session's runner to enter a busy state. SessionStatus is flipped
// inside Runner.startShell's serialized transition, so cancel can't no-op once
// we observe it.
const waitForBusy = (sessionID: SessionID, duration: Duration.Input = "2 seconds") =>
  pollWithTimeout(
    Effect.gen(function* () {
      const status = yield* SessionStatus.Service
      const s = yield* status.get(sessionID)
      return s.type === "busy" ? (true as const) : undefined
    }),
    `session ${sessionID} never became busy`,
    duration,
  )

const hasBash = Effect.sync(() => Bun.which("bash") !== null)

const deferredAsPromise = <A>(deferred: Deferred.Deferred<A>): PromiseLike<A> => ({
  then: (onfulfilled, onrejected) => {
    Effect.runFork(
      Deferred.await(deferred).pipe(
        Effect.match({
          onFailure: (error) => {
            onrejected?.(error)
          },
          onSuccess: (value) => {
            onfulfilled?.(value)
          },
        }),
      ),
    )
    return deferredAsPromise(deferred) as PromiseLike<never>
  },
})

function defer<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const succeedVoid = (deferred: Deferred.Deferred<void>) => {
  Effect.runSync(Deferred.succeed(deferred, void 0).pipe(Effect.ignore))
}

const user = Effect.fn("test.user")(function* (sessionID: SessionID, text: string) {
  const session = yield* Session.Service
  const msg = yield* session.updateMessage({
    id: MessageID.ascending(),
    role: "user",
    sessionID,
    agent: "build",
    model: ref,
    time: { created: Date.now() },
  })
  yield* session.updatePart({
    id: PartID.ascending(),
    messageID: msg.id,
    sessionID,
    type: "text",
    text,
  })
  return msg
})

const seed = Effect.fn("test.seed")(function* (sessionID: SessionID, opts?: { finish?: string }) {
  const session = yield* Session.Service
  const msg = yield* user(sessionID, "hello")
  const assistant: SessionV1.Assistant = {
    id: MessageID.ascending(),
    role: "assistant",
    parentID: msg.id,
    sessionID,
    mode: "build",
    agent: "build",
    cost: 0,
    path: { cwd: "/tmp", root: "/tmp" },
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    modelID: ref.modelID,
    providerID: ref.providerID,
    time: { created: Date.now() },
    ...(opts?.finish ? { finish: opts.finish } : {}),
  }
  yield* session.updateMessage(assistant)
  yield* session.updatePart({
    id: PartID.ascending(),
    messageID: assistant.id,
    sessionID,
    type: "text",
    text: "hi there",
  })
  return { user: msg, assistant }
})

const addSubtask = (sessionID: SessionID, messageID: MessageID, model = ref) =>
  Effect.gen(function* () {
    const session = yield* Session.Service
    yield* session.updatePart({
      id: PartID.ascending(),
      messageID,
      sessionID,
      type: "subtask",
      prompt: "look into the cache key path",
      description: "inspect bug",
      agent: "general",
      model,
    })
  })

const boot = Effect.fn("test.boot")(function* (input?: { title?: string }) {
  const config = yield* Config.Service
  const prompt = yield* SessionPrompt.Service
  const run = yield* SessionRunState.Service
  const sessions = yield* Session.Service
  yield* config.get()
  const chat = yield* sessions.create(input ?? { title: "Pinned" })
  return { prompt, run, sessions, chat }
})

// Loop semantics

noLLMServer.instance(
  "loop exits immediately when last assistant has stop finish",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      yield* seed(chat.id, { finish: "stop" })

      const result = yield* prompt.loop({ sessionID: chat.id })
      expect(result.info.role).toBe("assistant")
      if (result.info.role === "assistant") expect(result.info.finish).toBe("stop")
    }),
  { config: cfg },
)

noLLMServer.instance(
  "loop exits for a completed parent turn with nonmonotonic message IDs",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      const userID = MessageID.make("msg_z_user")
      const assistantID = MessageID.make("msg_a_assistant")
      yield* sessions.updateMessage({
        id: userID,
        role: "user",
        sessionID: chat.id,
        agent: "build",
        model: ref,
        time: { created: 100 },
      })
      yield* sessions.updateMessage({
        id: assistantID,
        role: "assistant",
        parentID: userID,
        sessionID: chat.id,
        mode: "build",
        agent: "build",
        cost: 0,
        path: { cwd: "/tmp", root: "/tmp" },
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        modelID: ref.modelID,
        providerID: ref.providerID,
        time: { created: 200, completed: 201 },
        finish: "stop",
      })

      const result = yield* prompt.loop({ sessionID: chat.id })

      expect(result.info.id).toBe(assistantID)
    }),
  { config: cfg },
)

it.instance("loop exits without an LLM request for interrupted orphan tool calls", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const seeded = yield* seed(chat.id, { finish: "stop" })
    yield* sessions.updatePart({
      id: PartID.ascending(),
      messageID: seeded.assistant.id,
      sessionID: chat.id,
      type: "tool",
      callID: "interrupted-call",
      tool: "edit",
      state: {
        status: "error",
        input: {},
        error: "Tool execution aborted",
        metadata: { interrupted: true },
        time: { start: 1, end: 2 },
      },
    })

    const result = yield* prompt.loop({ sessionID: chat.id })
    expect(result.info.id).toBe(seeded.assistant.id)
    expect(yield* llm.hits).toHaveLength(0)
  }),
)

it.instance("loop calls LLM and returns assistant message", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({
      title: "Pinned",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    yield* llm.text("world")

    const result = yield* prompt.loop({ sessionID: chat.id })
    expect(result.info.role).toBe("assistant")
    const parts = result.parts.filter((p) => p.type === "text")
    expect(parts.some((p) => p.type === "text" && p.text === "world")).toBe(true)
    expect(yield* llm.hits).toHaveLength(1)
  }),
)

withMcpInstructions.instance(
  "loop includes MCP instructions in model system context",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({
        title: "Pinned",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* llm.hang
      yield* user(chat.id, "hello")

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* awaitWithTimeout(llm.wait(1), "timed out waiting for MCP instruction request", "10 seconds")

      const hits = yield* llm.hits
      const body = JSON.stringify(hits[0]?.body)
      expect(body).toContain('<server name=\\"guide-server\\">')
      expect(body).toContain("Use lookup before mutate.")
      yield* Fiber.interrupt(fiber)
    }),
  15_000,
)

it.instance("legacy prompt emits message events without session.next events", () =>
  Effect.gen(function* () {
    const events = yield* EventV2Bridge.Service
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({
      title: "Pinned",
      agent: "plan",
      model: { providerID: ProviderV2.ID.make("old"), id: ModelV2.ID.make("old-model") },
    })
    const seen: string[] = []
    const off = yield* events.listen((event) => {
      seen.push(event.type)
      return Effect.void
    })

    const first = yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      model: ref,
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    const second = yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "again" }],
    })
    yield* off

    expect(first.info.role).toBe("user")
    expect(second.info.role).toBe("user")
    if (first.info.role === "user" && second.info.role === "user") {
      expect(first.info.model).toEqual(ref)
      expect(second.info.model).toEqual(ref)
    }
    expect(yield* sessions.get(chat.id)).toMatchObject({
      agent: "build",
      model: { providerID: ref.providerID, id: ref.modelID },
    })
    expect(seen).toContain(Session.Event.Updated.type)
    expect(seen).toContain(MessageV2.Event.Updated.type)
    expect(seen).toContain(MessageV2.Event.PartUpdated.type)
    expect(seen.filter((type) => type.startsWith("session.next."))).toEqual([])
  }),
)

it.instance("loop surfaces content-filter finishes as session errors", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const events = yield* EventV2Bridge.Service
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const errors: NonNullable<SessionV1.Assistant["error"]>[] = []
    const expected = {
      name: "ContentFilterError",
      data: { message: "The response was blocked by the provider's content filter" },
    } satisfies NonNullable<SessionV1.Assistant["error"]>
    const off = yield* events.listen((event) => {
      if (event.type !== Session.Event.Error.type) return Effect.void
      const data = event.data as typeof Session.Event.Error.data.Type
      if (data.sessionID === chat.id && data.error) errors.push(data.error)
      return Effect.void
    })

    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    yield* llm.push(reply().text("partial response").contentFilter())

    const result = yield* prompt.loop({ sessionID: chat.id })
    const stored = yield* MessageV2.get({ sessionID: chat.id, messageID: result.info.id })
    yield* off

    expect(yield* llm.hits).toHaveLength(1)
    expect(result.info.role).toBe("assistant")
    expect(stored.info.role).toBe("assistant")
    if (result.info.role === "assistant" && stored.info.role === "assistant") {
      expect(result.info.finish).toBe("content-filter")
      expect(result.info.error).toEqual(expected)
      expect(stored.info.error).toEqual(result.info.error)
      expect(errors).toContainEqual(expected)
    }
    expect(result.parts).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "text", text: "partial response" })]),
    )
  }),
)

it.instance("loop moves to another model family when the provider does not offer the model", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => {
      const base = providerCfg(url)
      const model = base.provider.test.models["test-model"]
      return {
        ...base,
        model: "test/alpha/main",
        small_model: "test/beta/backup",
        provider: {
          test: {
            ...base.provider.test,
            models: {
              "alpha/main": { ...model, id: "alpha/main" },
              "beta/backup": { ...model, id: "beta/backup" },
            },
          },
        },
      }
    })
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    // The stream error teai sent on 2026-12-18, as a chunk inside a 200 response.
    yield* llm.push(
      raw({
        chunks: [
          {
            error: {
              message:
                "Generation did not complete: API error (404): Upstream rejected the request: model not available at this provider. Retry shortly.",
              type: "upstream_error",
              code: "generation_failed",
            },
          },
        ],
      }),
    )
    yield* llm.text("done by backup")

    const result = yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      model: { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("alpha/main") },
      parts: [{ type: "text", text: "hello" }],
    })

    expect((yield* llm.inputs).map((input) => input.model)).toEqual(["alpha/main", "beta/backup"])
    expect(result.info.role === "assistant" && result.info.modelID).toBe(ModelV2.ID.make("beta/backup"))
    expect(result.info.role === "assistant" && result.info.error).toBeUndefined()
    expect(result.parts).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "text", text: "done by backup" })]),
    )
  }),
)

// 2026-12-22: after teai refused the main model, the fallback landed on an agent's Ollama model that had been
// removed (`404 model 'qwen3-coder:30b' not found`) and the turn ended with other configured models untried.
const threeModels = (url: string) => {
  const base = providerCfg(url)
  const model = base.provider.test.models["test-model"]
  return {
    ...base,
    model: "test/alpha/main",
    small_model: "test/beta/backup",
    agent: { coder: { model: "test/gamma/third" } },
    provider: {
      test: {
        ...base.provider.test,
        models: {
          "alpha/main": { ...model, id: "alpha/main" },
          "beta/backup": { ...model, id: "beta/backup" },
          "gamma/third": { ...model, id: "gamma/third" },
        },
      },
    },
  }
}
const notFound = (id: string) => ({ error: { message: `model '${id}' not found`, type: "not_found_error" } })

it.instance("loop skips a fallback model the server does not have and tries the next one", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(threeModels)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* llm.push(
      raw({
        chunks: [
          {
            error: {
              message:
                "Generation did not complete: API error (404): Upstream rejected the request: model not available at this provider. Retry shortly.",
              type: "upstream_error",
              code: "generation_failed",
            },
          },
        ],
      }),
    )
    yield* llm.error(404, notFound("beta/backup"))
    yield* llm.text("done by third")

    const result = yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      model: { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("alpha/main") },
      parts: [{ type: "text", text: "hello" }],
    })

    expect((yield* llm.inputs).map((input) => input.model)).toEqual(["alpha/main", "beta/backup", "gamma/third"])
    expect(result.info.role === "assistant" && result.info.modelID).toBe(ModelV2.ID.make("gamma/third"))
    expect(result.info.role === "assistant" && result.info.error).toBeUndefined()
    expect(result.parts).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "text", text: "done by third" })]),
    )
  }),
)

// 2027-01-02: teai's balance had run out and the turn had moved to a local model that answered. Its first tool
// step filled that model's window, and the session ended because the summary was only retried on the blocked
// model the user had picked.
it.instance("loop compacts on the model the turn moved to when the picked and compaction models are blocked", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => {
      const base = threeModels(url)
      const models = base.provider.test.models
      return {
        ...base,
        agent: { ...base.agent, compaction: { model: "test/beta/backup" } },
        provider: {
          test: {
            ...base.provider.test,
            models: { ...models, "gamma/third": { ...models["gamma/third"], limit: { context: 8191, output: 4096 } } },
          },
        },
      }
    })
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({
      title: "Pinned",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    const blocked = (id: string) =>
      raw({
        chunks: [
          {
            error: {
              message: `Generation did not complete: API error (503): Upstream provider for \`${id}\` is blocked at the account level (upstream returned 402, typically an exhausted balance or a revoked key). Retry shortly.`,
              type: "upstream_error",
              code: "generation_failed",
            },
          },
        ],
      })
    yield* llm.push(blocked("alpha/main"), blocked("beta/backup"))
    yield* llm.push(reply().tool("first", { value: "first" }).usage({ input: 11900, output: 100 }).stop())
    yield* llm.push(blocked("beta/backup"))
    yield* llm.text("summary by third")
    yield* llm.text("done by third")

    const result = yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      model: { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("alpha/main") },
      parts: [{ type: "text", text: "hello" }],
    })

    expect((yield* llm.inputs).map((input) => input.model)).toEqual([
      "alpha/main",
      "beta/backup",
      "gamma/third",
      "beta/backup",
      "gamma/third",
      "gamma/third",
    ])
    expect(result.info.role === "assistant" && result.info.error).toBeUndefined()
    expect(result.parts).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "text", text: "done by third" })]),
    )
  }),
)

it.instance("loop reports a missing model the user picked instead of moving to another model", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(threeModels)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* llm.error(404, notFound("alpha/main"))

    const result = yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      model: { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("alpha/main") },
      parts: [{ type: "text", text: "hello" }],
    })

    expect((yield* llm.inputs).map((input) => input.model)).toEqual(["alpha/main"])
    expect(result.info.role === "assistant" && result.info.error?.name).toBe("APIError")
  }),
)

it.instance("loop surfaces length finishes as output-length errors once continuations are exhausted", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const events = yield* EventV2Bridge.Service
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const errors: NonNullable<SessionV1.Assistant["error"]>[] = []
    const expected = {
      name: "MessageOutputLengthError",
      data: {},
    } satisfies NonNullable<SessionV1.Assistant["error"]>
    const off = yield* events.listen((event) => {
      if (event.type !== Session.Event.Error.type) return Effect.void
      const data = event.data as typeof Session.Event.Error.data.Type
      if (data.sessionID === chat.id && data.error) errors.push(data.error)
      return Effect.void
    })

    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    for (let i = 0; i <= SessionOutputLimit.MAX_OUTPUT_CONTINUES; i++)
      yield* llm.push(reply().text(`partial response ${i}`).length())

    const result = yield* prompt.loop({ sessionID: chat.id })
    const stored = yield* MessageV2.get({ sessionID: chat.id, messageID: result.info.id })
    yield* off

    expect(yield* llm.hits).toHaveLength(SessionOutputLimit.MAX_OUTPUT_CONTINUES + 1)
    expect(result.info.role).toBe("assistant")
    expect(stored.info.role).toBe("assistant")
    if (result.info.role === "assistant" && stored.info.role === "assistant") {
      expect(result.info.finish).toBe("length")
      expect(result.info.error).toEqual(expected)
      expect(stored.info.error).toEqual(result.info.error)
      expect(errors).toContainEqual(expected)
    }
    expect(result.parts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "text", text: `partial response ${SessionOutputLimit.MAX_OUTPUT_CONTINUES}` }),
      ]),
    )
  }),
)

it.instance("loop continues automatically after an output-length finish", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })

    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    yield* llm.push(reply().text("partial response").length())
    yield* llm.push(reply().text("the rest").stop())

    const result = yield* prompt.loop({ sessionID: chat.id })
    const messages = yield* sessions.messages({ sessionID: chat.id })

    expect(yield* llm.hits).toHaveLength(2)
    expect(result.info.role).toBe("assistant")
    if (result.info.role === "assistant") {
      expect(result.info.finish).toBe("stop")
      expect(result.info.error).toBeUndefined()
    }
    expect(
      messages.some((message) =>
        message.parts.some(
          (part) => part.type === "text" && part.synthetic && part.text === SessionOutputLimit.continuePrompt(),
        ),
      ),
    ).toBe(true)
  }),
)

it.instance("loop stops provider overflow instead of auto-compacting when disabled", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => ({
      ...providerCfg(url),
      compaction: { auto: false },
    }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })

    yield* llm.error(413, { error: { message: "request entity too large" } })
    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })

    const result = yield* prompt.loop({ sessionID: chat.id })
    const messages = yield* sessions.messages({ sessionID: chat.id })

    expect(result.info.role).toBe("assistant")
    if (result.info.role === "assistant") {
      expect(result.info.error?.name).toBe("ContextOverflowError")
      expect(result.info.finish).toBe("error")
    }
    expect(messages.some((message) => message.parts.some((part) => part.type === "compaction"))).toBe(false)
  }),
)

// /loop(TUI)は、自動要約のあとサーバーが元の依頼を複製して送り直したメッセージを、パーツの中身や
// metadata.source = "loop" の印で「ループの回の続き」と見分ける。その前提(複製のパーツが元と同じ)を固定する。
it.instance("provider overflow auto-compacts and replays the request with identical parts (text, metadata.source)", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })

    // 要約に残す以前の会話
    yield* prompt.prompt({ sessionID: chat.id, agent: "build", noReply: true, parts: [{ type: "text", text: "earlier" }] })

    // ループの回(依頼文には source: "loop" の印)。プロバイダーが文脈あふれを返す → 自動要約 → 複製して送り直し
    const loopMessageID = MessageID.ascending()
    yield* prompt.prompt({
      sessionID: chat.id,
      messageID: loopMessageID,
      agent: "build",
      noReply: true,
      parts: [
        { type: "text", text: "今の時刻を一言で", metadata: { source: "loop" } },
        { type: "text", text: "Review the recent changes." },
      ],
    })
    // タイトル生成の依頼(非同期)が順番待ちの応答を先に取らないよう、本文の依頼だけに割り当てる
    const main = (hit: { body: Record<string, unknown> }) => !JSON.stringify(hit.body).includes("title generator")
    yield* llm.pushMatch(main, httpError(413, { error: { message: "request entity too large" } }))
    yield* llm.pushMatch(main, reply().text("summary of the conversation").stop())
    yield* llm.pushMatch(main, reply().text("10時です").stop())
    yield* prompt.loop({ sessionID: chat.id })

    const messages = yield* sessions.messages({ sessionID: chat.id })
    const users = messages.filter((message) => message.info.role === "user")
    const original = users.find((message) => message.info.id === loopMessageID)!
    const compactionIndex = messages.findIndex((message) => message.parts.some((part) => part.type === "compaction"))
    expect(compactionIndex).toBeGreaterThan(messages.indexOf(original))
    const compaction = messages[compactionIndex].parts.find((part) => part.type === "compaction")
    expect(compaction?.type === "compaction" && compaction.auto).toBe(true)
    // 要約のあとに届く最初のユーザーメッセージが複製(直前のユーザーメッセージは compaction)
    const replay = messages.slice(compactionIndex + 1).find((message) => message.info.role === "user")!
    expect(replay).toBeDefined()
    expect(replay.info.id).not.toBe(loopMessageID)
    const shape = (part: SessionV1.Part) => {
      const { id: _id, messageID: _messageID, sessionID: _sessionID, time: _time, ...rest } = part as SessionV1.Part & { time?: unknown }
      return rest
    }
    expect(replay.parts.map(shape)).toEqual(original.parts.map(shape))
    expect(replay.parts.map((part) => (part.type === "text" ? part.metadata?.source : undefined))).toEqual(["loop", undefined])
  }),
)

const BODY_LIMIT = 1024 * 1024
const bodySize = (hit: { body: Record<string, unknown> }) => Buffer.byteLength(JSON.stringify(hit.body))

// A session that has read two screenshots, then gets "やって". Each request over 1 MiB is answered the way teai
// answers it: the body is read as empty.
const screenshotSession = Effect.fnUntraced(function* (providerID: string) {
  const { llm } = yield* useServerConfig((url) => {
    const base = providerCfg(url)
    const model = base.provider.test.models["test-model"]
    return {
      ...base,
      permission: { request_cost: "allow" },
      provider: {
        [providerID]: {
          ...base.provider.test,
          models: { "test-model": { ...model, attachment: true, modalities: { input: ["text", "image"], output: ["text"] } } },
        },
      },
    }
  })
  const prompt = yield* SessionPrompt.Service
  const sessions = yield* Session.Service
  const chat = yield* sessions.create({ title: "Pinned" })
  const seeded = yield* seed(chat.id, { finish: "tool-calls" })
  yield* Effect.forEach(["390.png", "320.png"], (filename, index) =>
    sessions.updatePart({
      id: PartID.ascending(),
      messageID: seeded.assistant.id,
      sessionID: chat.id,
      type: "tool",
      callID: `read-${filename}`,
      tool: "read",
      state: {
        status: "completed",
        input: { filePath: filename },
        output: "Image read successfully",
        title: filename,
        metadata: {},
        time: { start: 1, end: 2 },
        attachments: [
          {
            id: PartID.ascending(),
            messageID: seeded.assistant.id,
            sessionID: chat.id,
            type: "file",
            mime: "image/png",
            filename,
            // Both fit on their own; together they do not.
            url: `data:image/png;base64,${["a", "b"][index].repeat(640_000)}`,
          },
        ],
      },
    }),
  )
  yield* prompt.prompt({
    sessionID: chat.id,
    agent: "build",
    model: { providerID: ProviderV2.ID.make(providerID), modelID: ref.modelID },
    noReply: true,
    parts: [{ type: "text", text: "やって" }],
  })
  yield* llm.pushMatch(
    (hit) => bodySize(hit) > BODY_LIMIT,
    httpError(400, {
      error: {
        code: "invalid_request",
        message: "Invalid JSON: EOF while parsing a value at line 1 column 0",
        type: "invalid_request_error",
      },
    }),
  )
  return { llm, prompt, chat }
})

// 2026-12-25 ses_d4f01b8f: two screenshots pushed the request over the limit, and every later message (even
// "やって") failed the same way.
it.instance("a teai session whose images outgrow the body limit sends the newest image only", () =>
  Effect.gen(function* () {
    const { llm, prompt, chat } = yield* screenshotSession("teai")
    yield* llm.push(reply().text("done").stop())
    const result = yield* prompt.loop({ sessionID: chat.id })

    expect(result.info.role === "assistant" && result.info.error).toBeFalsy()
    const hits = yield* llm.hits
    expect(hits.length).toBe(1)
    expect(bodySize(hits[0])).toBeLessThan(BODY_LIMIT)
    const body = JSON.stringify(hits[0].body)
    expect(body).toContain("b".repeat(1000))
    expect(body).not.toContain("a".repeat(1000))
    expect(body).toContain("390.png\\\" was left out")
  }),
)

it.instance("a request the server read as empty is compacted and sent again", () =>
  Effect.gen(function* () {
    const { llm, prompt, chat } = yield* screenshotSession("test")
    yield* llm.push(reply().text("summary of the conversation").stop())
    yield* llm.push(reply().text("done").stop())
    const result = yield* prompt.loop({ sessionID: chat.id })

    expect(result.info.role === "assistant" && result.info.error).toBeFalsy()
    expect(result.parts.some((part) => part.type === "text" && part.text === "done")).toBe(true)
    // Rejected with the images, then the summary, then the turn again without them.
    expect((yield* llm.hits).map((hit) => bodySize(hit) > BODY_LIMIT)).toEqual([true, false, false])
  }),
)

noLLMServer.instance.skip(
  "prompt emits v2 prompted and synthetic events (v2 projector disabled)",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })

      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        noReply: true,
        parts: [
          { type: "text", text: "hello v2" },
          {
            type: "file",
            mime: "text/plain",
            filename: "note.txt",
            url: "data:text/plain;base64,bm90ZSBjb250ZW50",
          },
        ],
      })

      const messages = yield* SessionV2.Service.use((session) => session.messages({ sessionID: chat.id })).pipe(
        Effect.provide(
          LayerNode.compile(SessionV2.node, [
            [SessionExecution.node, SessionExecution.noopLayer],
            [LocationServiceMap.node, locationServiceMapLayer],
          ]),
        ),
      )
      const { db } = yield* Database.Service
      const row = yield* db
        .select()
        .from(SessionMessageTable)
        .where(eq(SessionMessageTable.session_id, chat.id))
        .get()
        .pipe(Effect.orDie)
      expect(messages.find((message) => message.type === "user")).toMatchObject({ type: "user", text: "hello v2" })
      expect(typeof row?.data.time.created).toBe("number")
      expect(messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "synthetic", text: expect.stringContaining("Called the Read tool") }),
          expect.objectContaining({ type: "synthetic", text: "note content" }),
        ]),
      )
    }),
  { config: cfg },
)

it.instance("static loop returns assistant text through local provider", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Prompt provider",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })

    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })

    yield* llm.text("world")

    const result = yield* prompt.loop({ sessionID: session.id })
    expect(result.info.role).toBe("assistant")
    expect(result.parts.some((part) => part.type === "text" && part.text === "world")).toBe(true)
    expect(yield* llm.hits).toHaveLength(1)
    expect(yield* llm.pending).toBe(0)
  }),
)

it.instance("static loop consumes queued replies across turns", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Prompt provider turns",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })

    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello one" }],
    })

    yield* llm.text("world one")

    const first = yield* prompt.loop({ sessionID: session.id })
    expect(first.info.role).toBe("assistant")
    expect(first.parts.some((part) => part.type === "text" && part.text === "world one")).toBe(true)

    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello two" }],
    })

    yield* llm.text("world two")

    const second = yield* prompt.loop({ sessionID: session.id })
    expect(second.info.role).toBe("assistant")
    expect(second.parts.some((part) => part.type === "text" && part.text === "world two")).toBe(true)

    expect(yield* llm.hits).toHaveLength(2)
    expect(yield* llm.pending).toBe(0)
  }),
)

it.instance("loop continues when finish is tool-calls", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Pinned",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    yield* llm.tool("first", { value: "first" })
    yield* llm.text("second")

    const result = yield* prompt.loop({ sessionID: session.id })
    expect(yield* llm.calls).toBe(2)
    expect(result.info.role).toBe("assistant")
    if (result.info.role === "assistant") {
      expect(result.parts.some((part) => part.type === "text" && part.text === "second")).toBe(true)
      expect(result.info.finish).toBe("stop")
    }
  }),
)

it.instance("agents with a step limit see the remaining budget before it runs out", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => ({ ...providerCfg(url), agent: { build: { steps: 4 } } }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Pinned",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    yield* llm.tool("first", { value: "first" })
    yield* llm.tool("second", { value: "second" })
    yield* llm.text("done")

    yield* prompt.loop({ sessionID: session.id })
    const bodies = (yield* llm.hits).map((hit) => JSON.stringify(hit.body))
    expect(bodies).toHaveLength(3)
    expect(bodies[0]).toContain("Step budget: step 1 of 4. Tools stay available for 3 more steps")
    expect(bodies[0]).not.toContain("Stop widening the investigation")
    expect(bodies[1]).toContain("Step budget: step 2 of 4.")
    expect(bodies[1]).toContain("Stop widening the investigation")
    expect(bodies[2]).toContain("Tools stay available for 1 more step, including this one")
    // The note rides only on the request it was made for.
    expect(bodies[2]).not.toContain("step 2 of 4")
    const stored = JSON.stringify(yield* sessions.messages({ sessionID: session.id }))
    expect(stored).not.toContain("Step budget")
  }),
)

it.instance("agents without a step limit get no budget note", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({ title: "Pinned" })
    yield* prompt.prompt({ sessionID: session.id, agent: "build", noReply: true, parts: [{ type: "text", text: "hello" }] })
    yield* llm.text("world")

    yield* prompt.loop({ sessionID: session.id })
    expect(JSON.stringify((yield* llm.hits)[0]?.body)).not.toContain("Step budget")
  }),
)

it.instance("workflow guard stops after three rejections and accepts a new request in the same session", () =>
  Effect.gen(function* () {
    const { directory } = yield* TestInstance
    const plugin = path.join(directory, "reject-workflow.mjs")
    yield* writeText(plugin, `export default async () => ({ "tool.execute.before": (input) => {
      if (input.tool === "grep") throw new Error("Sente: five identical results without progress.")
    } })`)
    const { llm } = yield* useServerConfig((url) => ({ ...providerCfg(url), plugin: [pathToFileURL(plugin).href] }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({ title: "Pinned" })
    const ask = (text: string) => prompt.prompt({ sessionID: session.id, agent: "build", parts: [{ type: "text", text }] })

    for (let i = 0; i < 3; i++) yield* llm.tool("grep", { pattern: "same", path: directory })
    yield* llm.textMatch(isTitle, "Pinned")
    yield* llm.textMatch(isWork, "new request completed")

    const stopped = yield* ask("repeat the same attempt")
    expect(yield* llm.calls).toBe(3)
    const notes = stopped.parts.filter((part) => part.type === "text" && part.metadata?.workflowLoop)
    expect(notes).toHaveLength(1)

    const resumed = yield* prompt.loop({ sessionID: session.id })
    expect(resumed.info.id).toBe(stopped.info.id)
    expect(resumed.parts).toEqual(stopped.parts)
    expect(yield* llm.calls).toBe(3)

    const note = notes[0]
    if (note?.type !== "text") throw new Error("missing stop note")
    expect(note.time?.end).toBeDefined()
    yield* sessions.updatePart({ ...note, metadata: { executionStopped: true } })
    const next = yield* ask("try a different approach")
    expect(workHits(yield* llm.hits)).toHaveLength(4)
    expect(next.parts.some((part) => part.type === "text" && part.text === "new request completed")).toBe(true)
  }),
)

it.instance("loop continues when finish is unknown", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Pinned",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    yield* llm.push(reply())
    yield* llm.text("second")

    const result = yield* prompt.loop({ sessionID: session.id })
    expect(yield* llm.calls).toBe(2)
    expect(result.info.role).toBe("assistant")
    if (result.info.role === "assistant") {
      expect(result.parts.some((part) => part.type === "text" && part.text === "second")).toBe(true)
      expect(result.info.finish).toBe("stop")
    }
  }),
)

it.instance("glob tool keeps instance context during prompt runs", () =>
  Effect.gen(function* () {
    const { dir, llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Glob context",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    const file = path.join(dir, "probe.txt")
    yield* writeText(file, "probe")

    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "find text files" }],
    })
    yield* llm.tool("glob", { pattern: "**/*.txt" })
    yield* llm.text("done")

    const result = yield* prompt.loop({ sessionID: session.id })
    expect(result.info.role).toBe("assistant")

    const msgs = yield* MessageV2.filterCompactedEffect(session.id)
    const tool = msgs
      .flatMap((msg) => msg.parts)
      .find(
        (part): part is CompletedToolPart =>
          part.type === "tool" && part.tool === "glob" && part.state.status === "completed",
      )
    if (!tool) return

    expect(tool.state.output).toContain(file)
    expect(tool.state.output).not.toContain("No context found for instance")
    expect(result.parts.some((part) => part.type === "text" && part.text === "done")).toBe(true)
  }),
)

it.instance("loop defers compaction after a completed answer until the next user input", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => providerCfg(url, { context: 8191, output: 4096 }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({ title: "Pinned" })
    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    yield* llm.text("done", { usage: { input: 11900, output: 100 } })
    // These responses bound the old loop and reveal any unsolicited calls.
    yield* llm.text("summary")
    yield* llm.text("next answer")

    const result = yield* prompt.loop({ sessionID: session.id })
    expect(yield* llm.calls).toBe(1)
    expect(result.parts.some((part) => part.type === "text" && part.text === "done")).toBe(true)
    const messages = yield* sessions.messages({ sessionID: session.id })
    expect(messages.some((message) => message.parts.some((part) => part.type === "compaction"))).toBe(false)
    expect(messages.filter((message) => message.info.role === "user")).toHaveLength(1)

    yield* prompt.loop({ sessionID: session.id })
    expect(yield* llm.calls).toBe(1)

    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "next question" }],
    })
    const next = yield* prompt.loop({ sessionID: session.id })
    expect(yield* llm.calls).toBe(3)
    expect(next.parts.some((part) => part.type === "text" && part.text === "next answer")).toBe(true)
    const history = yield* sessions.messages({ sessionID: session.id })
    expect(history.flatMap((message) => message.parts).filter((part) => part.type === "compaction")).toHaveLength(1)
  }),
)

it.instance("loop compacts and continues tool results even when finish is stop", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => providerCfg(url, { context: 8191, output: 4096 }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Pinned",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    yield* llm.push(reply().tool("first", { value: "first" }).usage({ input: 11900, output: 100 }).stop())
    yield* llm.text("summary")
    yield* llm.text("done", { usage: { input: 11900, output: 100 } })
    yield* llm.text("unexpected summary")
    yield* llm.text("unexpected continuation")

    const result = yield* prompt.loop({ sessionID: session.id })
    expect(yield* llm.calls).toBe(3)
    expect(result.parts.some((part) => part.type === "text" && part.text === "done")).toBe(true)
    const messages = yield* sessions.messages({ sessionID: session.id })
    expect(messages.flatMap((message) => message.parts).filter((part) => part.type === "compaction")).toHaveLength(1)
  }),
)

it.instance("loop continues when finish is stop but assistant has tool parts", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({
      title: "Pinned",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "hello" }],
    })
    yield* llm.push(reply().tool("first", { value: "first" }).stop())
    yield* llm.text("second")

    const result = yield* prompt.loop({ sessionID: session.id })
    expect(yield* llm.calls).toBe(2)
    expect(result.info.role).toBe("assistant")
    if (result.info.role === "assistant") {
      expect(result.parts.some((part) => part.type === "text" && part.text === "second")).toBe(true)
      expect(result.info.finish).toBe("stop")
    }
  }),
)

it.instance("failed subtask preserves metadata on error tool state", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => ({
      ...providerCfg(url),
      agent: {
        general: {
          model: "test/missing-model",
        },
      },
    }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* llm.tool("task", {
      description: "inspect bug",
      prompt: "look into the cache key path",
      subagent_type: "general",
    })
    yield* llm.text("done")
    const msg = yield* user(chat.id, "hello")
    yield* addSubtask(chat.id, msg.id)

    const result = yield* prompt.loop({ sessionID: chat.id })
    expect(result.info.role).toBe("assistant")
    expect(yield* llm.calls).toBe(2)

    const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
    const taskMsg = msgs.find((item) => item.info.role === "assistant" && item.info.agent === "general")
    expect(taskMsg?.info.role).toBe("assistant")
    if (!taskMsg || taskMsg.info.role !== "assistant") return

    const tool = errorTool(taskMsg.parts)
    if (!tool) return

    expect(tool.state.error).toContain("Tool execution failed")
    expect(tool.state.metadata).toBeDefined()
    expect(tool.state.metadata?.sessionId).toBeDefined()
    expect(tool.state.metadata?.model).toEqual({
      providerID: ProviderV2.ID.make("test"),
      modelID: ModelV2.ID.make("missing-model"),
    })
  }),
)

it.instance("subtask child inherits parent session external_directory allow", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({
      title: "Parent",
      permission: [{ permission: "external_directory", pattern: "/tmp/allowed/*", action: "allow" }],
    })
    yield* llm.text("done")
    const msg = yield* user(chat.id, "hello")
    yield* addSubtask(chat.id, msg.id)

    yield* prompt.loop({ sessionID: chat.id })

    const kids = yield* sessions.children(chat.id)
    expect(kids).toHaveLength(1)
    const child = kids[0]!
    const rules = child.permission ?? []
    expect(rules).toEqual(
      expect.arrayContaining([{ permission: "external_directory", pattern: "/tmp/allowed/*", action: "allow" }]),
    )
    expect(Permission.evaluate("external_directory", "/tmp/allowed/file", rules).action).toBe("allow")
    expect(Permission.evaluate("task", "anything", rules).action).toBe("deny")
  }),
)

noLLMServer.instance("prompt tools replace previous prompt tool rules", () =>
  Effect.gen(function* () {
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({ title: "Prompt tools" })

    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      tools: { bash: false },
      parts: [{ type: "text", text: "first" }],
    })
    yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      noReply: true,
      tools: { read: true },
      parts: [{ type: "text", text: "second" }],
    })

    const reloaded = yield* sessions.get(session.id)
    expect(reloaded.permission).toEqual([{ permission: "read", pattern: "*", action: "allow" }])
    expect(Permission.evaluate("bash", "anything", reloaded.permission ?? []).action).toBe("ask")
  }),
)

it.instance(
  "running subtask preserves metadata after tool-call transition",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      yield* llm.hang
      const msg = yield* user(chat.id, "hello")
      yield* addSubtask(chat.id, msg.id)

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)

      const tool = yield* pollWithTimeout(
        Effect.gen(function* () {
          const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
          const taskMsg = msgs.find((item) => item.info.role === "assistant" && item.info.agent === "general")
          const tool = taskMsg?.parts.find((part): part is SessionV1.ToolPart => part.type === "tool")
          if (tool?.state.status === "running" && tool.state.metadata?.sessionId) return tool
        }),
        "timed out waiting for running subtask metadata",
      )

      if (tool.state.status !== "running") return
      expect(typeof tool.state.metadata?.sessionId).toBe("string")
      expect(tool.state.title).toBeDefined()
      expect(tool.state.metadata?.model).toBeDefined()

      yield* prompt.cancel(chat.id)
      yield* Fiber.await(fiber)
    }),
  5_000,
)

it.instance(
  "running task tool preserves metadata after tool-call transition",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({
        title: "Pinned",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* llm.tool("task", {
        description: "inspect bug",
        prompt: "look into the cache key path",
        subagent_type: "general",
      })
      yield* llm.hang
      yield* user(chat.id, "hello")

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)

      const tool = yield* pollWithTimeout(
        Effect.gen(function* () {
          const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
          const assistant = msgs.findLast((item) => item.info.role === "assistant" && item.info.agent === "build")
          const tool = assistant?.parts.find(
            (part): part is SessionV1.ToolPart => part.type === "tool" && part.tool === "task",
          )
          if (tool?.state.status === "running" && tool.state.metadata?.sessionId) return tool
        }),
        "timed out waiting for running task metadata",
      )

      if (tool.state.status !== "running") return
      expect(typeof tool.state.metadata?.sessionId).toBe("string")
      expect(tool.state.title).toBe("inspect bug")
      expect(tool.state.metadata?.model).toBeDefined()

      yield* prompt.cancel(chat.id)
      yield* Fiber.await(fiber)
    }),
  10_000,
)

it.instance(
  "loop sets status to busy then idle",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const status = yield* SessionStatus.Service

      yield* llm.hang

      const chat = yield* sessions.create({})
      yield* user(chat.id, "hi")

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* llm.wait(1)
      expect((yield* status.get(chat.id)).type).toBe("busy")
      yield* prompt.cancel(chat.id)
      yield* Fiber.await(fiber)
      expect((yield* status.get(chat.id)).type).toBe("idle")
    }),
  3_000,
)

// Cancel semantics

it.instance("cancel interrupts loop and resolves with an assistant message", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* seed(chat.id)

    yield* llm.hang

    yield* user(chat.id, "more")

    const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
    yield* llm.wait(1)
    yield* waitForBusy(chat.id)
    yield* prompt.cancel(chat.id)
    const exit = yield* Fiber.await(fiber)
    expect(Exit.isSuccess(exit)).toBe(true)
    if (Exit.isSuccess(exit)) {
      expect(exit.value.info.role).toBe("assistant")
    }
  }),
)

it.instance("cancel records MessageAbortedError on interrupted process", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* llm.hang
    yield* user(chat.id, "hello")

    const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
    yield* llm.wait(1)
    yield* waitForBusy(chat.id)
    yield* prompt.cancel(chat.id)
    const exit = yield* Fiber.await(fiber)
    expect(Exit.isSuccess(exit)).toBe(true)
    if (Exit.isSuccess(exit)) {
      const info = exit.value.info
      if (info.role === "assistant") {
        expect(info.error?.name).toBe("MessageAbortedError")
      }
    }
  }),
)

raceNoLLMServer.instance(
  "finalizes assistant when cancelled before processor creation completes",
  () =>
    Effect.gen(function* () {
      processorCreateStarted.length = 0
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          processorCreateStarted.length = 0
        }),
      )

      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Processor creation race" })

      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "first" }],
      })

      const firstCreate = defer<void>()
      processorCreateStarted.push(firstCreate.resolve)
      const first = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Effect.promise(() => firstCreate.promise)

      yield* prompt.cancel(chat.id)
      const firstExit = yield* Fiber.await(first)
      expect(Exit.isSuccess(firstExit)).toBe(true)

      let messages = yield* sessions.messages({ sessionID: chat.id })
      const firstInterrupted = messages.at(-1)
      expect(firstInterrupted?.info.role).toBe("assistant")
      expect(firstInterrupted?.parts).toHaveLength(0)
      if (firstInterrupted?.info.role === "assistant") {
        expect(firstInterrupted.info.finish).toBeUndefined()
        expect(firstInterrupted.info.time.completed).toBeNumber()
        expect(firstInterrupted.info.error?.name).toBe("MessageAbortedError")
      }

      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "second" }],
      })

      const secondCreate = defer<void>()
      processorCreateStarted.push(secondCreate.resolve)
      const second = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Effect.promise(() => secondCreate.promise)

      yield* prompt.cancel(chat.id)
      const secondExit = yield* Fiber.await(second)
      expect(Exit.isSuccess(secondExit)).toBe(true)

      messages = yield* sessions.messages({ sessionID: chat.id })
      const poisonMessages = messages.filter(
        (message) =>
          message.info.role === "assistant" &&
          message.parts.length === 0 &&
          !message.info.finish &&
          !message.info.time.completed &&
          !message.info.error,
      )
      expect(poisonMessages).toHaveLength(0)

      const interruptedMessages = messages.filter(
        (message) =>
          message.info.role === "assistant" &&
          message.parts.length === 0 &&
          message.info.time.completed &&
          message.info.error?.name === "MessageAbortedError",
      )
      expect(interruptedMessages).toHaveLength(2)

      const lastUser = messages.at(-2)
      const lastAssistant = messages.at(-1)
      expect(lastUser?.info.role).toBe("user")
      expect(lastAssistant?.info.role).toBe("assistant")
      if (lastUser?.info.role === "user" && lastAssistant?.info.role === "assistant") {
        expect(lastAssistant.info.parentID).toBe(lastUser?.info.id)
      }
    }),
  { config: cfg },
  3_000,
)

noLLMServer.instance(
  "cancel finalizes subtask tool state",
  () =>
    Effect.gen(function* () {
      const ready = yield* Deferred.make<void>()
      const aborted = yield* Deferred.make<void>()
      const registry = yield* ToolRegistry.Service
      const { task } = yield* registry.named()
      const original = task.execute
      task.execute = (_args, ctx) =>
        Effect.callback<never>((_resume) => {
          ctx.abort.addEventListener("abort", () => succeedVoid(aborted), { once: true })
          if (ctx.abort.aborted) succeedVoid(aborted)
          succeedVoid(ready)
          return Effect.sync(() => succeedVoid(aborted))
        })
      yield* Effect.addFinalizer(() => Effect.sync(() => void (task.execute = original)))

      const { prompt, chat } = yield* boot()
      const msg = yield* user(chat.id, "hello")
      yield* addSubtask(chat.id, msg.id)

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* awaitWithTimeout(Deferred.await(ready), "timed out waiting for task tool to start", "10 seconds")
      yield* prompt.cancel(chat.id)

      const exit = yield* Fiber.await(fiber)
      expect(Exit.isSuccess(exit)).toBe(true)
      yield* awaitWithTimeout(Deferred.await(aborted), "timed out waiting for task tool abort", "10 seconds")

      const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
      const taskMsg = msgs.find((item) => item.info.role === "assistant" && item.info.agent === "general")
      expect(taskMsg?.info.role).toBe("assistant")
      if (!taskMsg || taskMsg.info.role !== "assistant") return

      const tool = toolPart(taskMsg.parts)
      expect(tool?.type).toBe("tool")
      if (!tool) return

      expect(tool.state.status).not.toBe("running")
      expect(taskMsg.info.time.completed).toBeDefined()
      expect(taskMsg.info.finish).toBeDefined()
    }),
  { config: cfg },
  30_000,
)

it.instance(
  "cancel propagates from slash command subtask to child session",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const status = yield* SessionStatus.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      yield* llm.hang
      const msg = yield* user(chat.id, "hello")
      yield* addSubtask(chat.id, msg.id)

      const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* llm.wait(1)

      const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
      const taskMsg = msgs.find((item) => item.info.role === "assistant" && item.info.agent === "general")
      const tool = taskMsg ? toolPart(taskMsg.parts) : undefined
      const sessionID = tool?.state.status === "running" ? tool.state.metadata?.sessionId : undefined
      expect(typeof sessionID).toBe("string")
      if (typeof sessionID !== "string") throw new Error("missing child session id")
      const childID = SessionID.make(sessionID)
      expect((yield* status.get(childID)).type).toBe("busy")

      yield* prompt.cancel(chat.id)
      const exit = yield* Fiber.await(fiber)
      expect(Exit.isSuccess(exit)).toBe(true)

      expect((yield* status.get(chat.id)).type).toBe("idle")
      expect((yield* status.get(childID)).type).toBe("idle")
    }),
  10_000,
)

it.instance(
  "cancel with queued callers resolves all cleanly",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Pinned" })
      yield* llm.hang
      yield* user(chat.id, "hello")

      const a = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* llm.wait(1)
      const b = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Effect.sleep(50)

      yield* prompt.cancel(chat.id)
      const [exitA, exitB] = yield* Effect.all([Fiber.await(a), Fiber.await(b)])
      expect(Exit.isSuccess(exitA)).toBe(true)
      expect(Exit.isSuccess(exitB)).toBe(true)
      if (Exit.isSuccess(exitA) && Exit.isSuccess(exitB)) {
        expect(exitA.value.info.id).toBe(exitB.value.info.id)
      }
    }),
  { git: true },
  10_000,
)

// Queue semantics

noLLMServer.instance("concurrent loop callers get same result", () =>
  Effect.gen(function* () {
    const { prompt, run, chat } = yield* boot()
    yield* seed(chat.id, { finish: "stop" })

    const [a, b] = yield* Effect.all([prompt.loop({ sessionID: chat.id }), prompt.loop({ sessionID: chat.id })], {
      concurrency: "unbounded",
    })

    expect(a.info.id).toBe(b.info.id)
    expect(a.info.role).toBe("assistant")
    yield* run.assertNotBusy(chat.id)
  }),
)

it.instance("concurrent loop callers all receive same error result", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })

    yield* llm.fail("boom")
    yield* user(chat.id, "hello")

    const [a, b] = yield* Effect.all([prompt.loop({ sessionID: chat.id }), prompt.loop({ sessionID: chat.id })], {
      concurrency: "unbounded",
    })
    expect(a.info.id).toBe(b.info.id)
    expect(a.info.role).toBe("assistant")
  }),
)

it.instance("prompt submitted during an active run is included in the next LLM input", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const gate = yield* Deferred.make<void>()
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })

    yield* llm.hold("first", deferredAsPromise(gate))
    yield* llm.text("second")

    const a = yield* prompt
      .prompt({
        sessionID: chat.id,
        agent: "build",
        model: ref,
        parts: [{ type: "text", text: "first" }],
      })
      .pipe(Effect.forkChild)

    yield* llm.wait(1)
    yield* waitForBusy(chat.id)

    const id = MessageID.ascending()
    const b = yield* prompt
      .prompt({
        sessionID: chat.id,
        messageID: id,
        agent: "build",
        model: ref,
        parts: [{ type: "text", text: "second" }],
      })
      .pipe(Effect.forkChild)

    yield* pollWithTimeout(
      sessions
        .messages({ sessionID: chat.id })
        .pipe(
          Effect.map((msgs) => (msgs.some((msg) => msg.info.role === "user" && msg.info.id === id) ? true : undefined)),
        ),
      "timed out waiting for second prompt to save",
    )

    yield* Deferred.succeed(gate, void 0)

    const [ea, eb] = yield* Effect.all([Fiber.await(a), Fiber.await(b)])
    expect(Exit.isSuccess(ea)).toBe(true)
    expect(Exit.isSuccess(eb)).toBe(true)
    expect(yield* llm.calls).toBe(2)

    const msgs = yield* sessions.messages({ sessionID: chat.id })
    const assistants = msgs.filter((msg) => msg.info.role === "assistant")
    expect(assistants).toHaveLength(2)
    const last = assistants.at(-1)
    if (!last || last.info.role !== "assistant") throw new Error("expected second assistant")
    expect(last.info.parentID).toBe(id)
    expect(last.parts.some((part) => part.type === "text" && part.text === "second")).toBe(true)

    const inputs = yield* llm.inputs
    expect(inputs).toHaveLength(2)
    const messages = inputs.at(-1)?.messages
    if (!Array.isArray(messages)) throw new Error("expected LLM messages")
    expect(messages.at(-1)).toEqual({ role: "user", content: "second" })
  }),
)

it.instance("assertNotBusy fails with BusyError when loop running", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const run = yield* SessionRunState.Service
    const sessions = yield* Session.Service
    yield* llm.hang

    const chat = yield* sessions.create({})
    yield* user(chat.id, "hi")

    const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
    yield* llm.wait(1)
    yield* waitForBusy(chat.id)

    const exit = yield* run.assertNotBusy(chat.id).pipe(Effect.exit)
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
      expect(Cause.squash(exit.cause)).toBeInstanceOf(Session.BusyError)
      expect(Cause.squash(exit.cause)).toMatchObject({ _tag: "SessionBusyError", sessionID: chat.id })
    }

    yield* prompt.cancel(chat.id)
    yield* Fiber.await(fiber)
  }),
)

noLLMServer.instance("assertNotBusy succeeds when idle", () =>
  Effect.gen(function* () {
    const run = yield* SessionRunState.Service
    const sessions = yield* Session.Service

    const chat = yield* sessions.create({})
    const exit = yield* run.assertNotBusy(chat.id).pipe(Effect.exit)
    expect(Exit.isSuccess(exit)).toBe(true)
  }),
)

// Shell semantics

it.instance("shell rejects with BusyError when loop running", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* llm.hang
    yield* user(chat.id, "hi")

    const fiber = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
    yield* llm.wait(1)
    yield* waitForBusy(chat.id)

    const exit = yield* prompt.shell({ sessionID: chat.id, agent: "build", command: "echo hi" }).pipe(Effect.exit)
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
      expect(Cause.squash(exit.cause)).toBeInstanceOf(Session.BusyError)
      expect(Cause.squash(exit.cause)).toMatchObject({ _tag: "SessionBusyError", sessionID: chat.id })
    }

    yield* prompt.cancel(chat.id)
    yield* Fiber.await(fiber)
  }),
)

unixNoLLMServer(
  "shell captures stdout and stderr in completed tool output",
  () =>
    Effect.gen(function* () {
      const { prompt, run, chat } = yield* boot()
      const result = yield* prompt.shell({
        sessionID: chat.id,
        agent: "build",
        command: "printf out && printf err >&2",
      })

      expect(result.info.role).toBe("assistant")
      const tool = completedTool(result.parts)
      if (!tool) return

      expect(tool.state.output).toContain("out")
      expect(tool.state.output).toContain("err")
      expect(tool.state.metadata.output).toContain("out")
      expect(tool.state.metadata.output).toContain("err")
      yield* run.assertNotBusy(chat.id)
    }),
  { config: cfg },
)

unixNoLLMServer(
  "shell completes a fast command on the preferred shell",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const { prompt, run, chat } = yield* boot()
      const result = yield* prompt.shell({
        sessionID: chat.id,
        agent: "build",
        command: "pwd",
      })

      expect(result.info.role).toBe("assistant")
      const tool = completedTool(result.parts)
      if (!tool) return

      expect(tool.state.input.command).toBe("pwd")
      expect(tool.state.output).toContain(dir)
      expect(tool.state.metadata.output).toContain(dir)
      yield* run.assertNotBusy(chat.id)
    }),
  { config: cfg },
)

unixNoLLMServer(
  "shell uses configured shell over env shell",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        if (!(yield* hasBash)) return

        const { prompt, chat } = yield* boot()
        const result = yield* prompt.shell({
          sessionID: chat.id,
          agent: "build",
          command: "[[ 1 -eq 1 ]] && printf configured",
        })

        const tool = completedTool(result.parts)
        if (!tool) return
        expect(tool.state.output).toContain("configured")
      }),
    ),
  { config: { ...cfg, shell: "bash" } },
  30_000,
)

unixNoLLMServer(
  "shell commands can change directory after startup",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        const { directory: dir } = yield* TestInstance
        const { prompt, run, chat } = yield* boot()
        const parent = path.dirname(dir)
        const result = yield* prompt.shell({
          sessionID: chat.id,
          agent: "build",
          command: "cd .. && pwd",
        })

        expect(result.info.role).toBe("assistant")
        const tool = completedTool(result.parts)
        if (!tool) return

        expect(tool.state.output).toContain(parent)
        expect(tool.state.metadata.output).toContain(parent)
        yield* run.assertNotBusy(chat.id)
      }),
    ),
  { config: cfg },
)

unixNoLLMServer(
  "shell lists files from the project directory",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const { prompt, run, chat } = yield* boot()
      yield* writeText(path.join(dir, "README.md"), "# e2e\n")

      const result = yield* prompt.shell({
        sessionID: chat.id,
        agent: "build",
        command: "command ls",
      })

      expect(result.info.role).toBe("assistant")
      const tool = completedTool(result.parts)
      if (!tool) return

      expect(tool.state.input.command).toBe("command ls")
      expect(tool.state.output).toContain("README.md")
      expect(tool.state.metadata.output).toContain("README.md")
      yield* run.assertNotBusy(chat.id)
    }),
  { config: cfg },
)

unixNoLLMServer(
  "shell captures stderr from a failing command",
  () =>
    Effect.gen(function* () {
      const { prompt, run, chat } = yield* boot()
      const result = yield* prompt.shell({
        sessionID: chat.id,
        agent: "build",
        command: "command -v __nonexistent_cmd_e2e__ || echo 'not found' >&2; exit 1",
      })

      expect(result.info.role).toBe("assistant")
      const tool = completedTool(result.parts)
      if (!tool) return

      expect(tool.state.output).toContain("not found")
      expect(tool.state.metadata.output).toContain("not found")
      yield* run.assertNotBusy(chat.id)
    }),
  { config: cfg },
)

unixNoLLMServer(
  "shell updates running metadata before process exit",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        const { prompt, chat } = yield* boot()

        const fiber = yield* prompt
          .shell({ sessionID: chat.id, agent: "build", command: "printf first && sleep 0.2 && printf second" })
          .pipe(Effect.forkChild)

        yield* pollWithTimeout(
          Effect.gen(function* () {
            const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
            const taskMsg = msgs.find((item) => item.info.role === "assistant")
            const tool = taskMsg ? toolPart(taskMsg.parts) : undefined
            if (tool?.state.status === "running" && tool.state.metadata?.output.includes("first")) return true
          }),
          "timed out waiting for running shell metadata",
        )

        const exit = yield* Fiber.await(fiber)
        expect(Exit.isSuccess(exit)).toBe(true)
      }),
    ),
  { config: cfg },
  30_000,
)

it.instance(
  "loop waits while shell runs and starts after shell exits",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({
        title: "Pinned",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* llm.text("after-shell")

      const sh = yield* prompt
        .shell({ sessionID: chat.id, agent: "build", command: "sleep 0.2" })
        .pipe(Effect.forkChild)
      yield* waitForBusy(chat.id)

      const loop = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Effect.sleep(50)

      expect(yield* llm.calls).toBe(0)

      yield* Fiber.await(sh)
      const exit = yield* Fiber.await(loop)

      expect(Exit.isSuccess(exit)).toBe(true)
      if (Exit.isSuccess(exit)) {
        expect(exit.value.info.role).toBe("assistant")
        expect(exit.value.parts.some((part) => part.type === "text" && part.text === "after-shell")).toBe(true)
      }
      expect(yield* llm.calls).toBe(1)
    }),
  { git: true },
  10_000,
)

it.instance(
  "shell completion resumes queued loop callers",
  () =>
    Effect.gen(function* () {
      const { llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({
        title: "Pinned",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* llm.text("done")

      const sh = yield* prompt
        .shell({ sessionID: chat.id, agent: "build", command: "sleep 0.2" })
        .pipe(Effect.forkChild)
      yield* waitForBusy(chat.id)

      const a = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      const b = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Effect.sleep(50)

      expect(yield* llm.calls).toBe(0)

      yield* Fiber.await(sh)
      const [ea, eb] = yield* Effect.all([Fiber.await(a), Fiber.await(b)])

      expect(Exit.isSuccess(ea)).toBe(true)
      expect(Exit.isSuccess(eb)).toBe(true)
      if (Exit.isSuccess(ea) && Exit.isSuccess(eb)) {
        expect(ea.value.info.id).toBe(eb.value.info.id)
        expect(ea.value.info.role).toBe("assistant")
      }
      expect(yield* llm.calls).toBe(1)
    }),
  { git: true },
  10_000,
)

unix(
  "command ! expansion uses configured shell over env shell",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        if (!(yield* hasBash)) return
        const { llm } = yield* useServerConfig((url) => ({
          ...providerCfg(url),
          shell: "bash",
          command: {
            probe: {
              template: "Probe: !`[[ 1 -eq 1 ]] && printf configured`",
            },
          },
        }))

        const { prompt, chat } = yield* boot()
        yield* llm.text("done")

        const result = yield* prompt.command({
          sessionID: chat.id,
          command: "probe",
          arguments: "",
        })

        expect(result.info.role).toBe("assistant")
        const inputs = yield* llm.inputs
        expect(JSON.stringify(inputs.at(-1)?.messages)).toContain("configured")
      }),
    ),
  30_000,
)

unixNoLLMServer(
  "cancel interrupts shell and resolves cleanly",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        const { prompt, run, chat } = yield* boot()
        const { directory: dir } = yield* TestInstance
        const afs = yield* FSUtil.Service
        const ready = path.join(dir, ".shell-ready")

        const sh = yield* prompt
          .shell({ sessionID: chat.id, agent: "build", command: ": > '.shell-ready'; sleep 30" })
          .pipe(Effect.forkChild)
        yield* pollWithTimeout(
          afs.existsSafe(ready).pipe(Effect.map((exists) => (exists ? (true as const) : undefined))),
          "shell never created readiness marker",
        )

        yield* prompt.cancel(chat.id)

        const status = yield* SessionStatus.Service
        expect((yield* status.get(chat.id)).type).toBe("idle")
        const busy = yield* run.assertNotBusy(chat.id).pipe(Effect.exit)
        expect(Exit.isSuccess(busy)).toBe(true)

        const exit = yield* Fiber.await(sh)
        expect(Exit.isSuccess(exit)).toBe(true)
        if (Exit.isSuccess(exit)) {
          expect(exit.value.info.role).toBe("assistant")
          const tool = completedTool(exit.value.parts)
          if (tool) {
            expect(tool.state.output).toContain("User aborted the command")
          }
        }
      }),
    ),
  { git: true, config: cfg },
  30_000,
)

unixNoLLMServer(
  "cancel persists aborted shell result when shell ignores TERM",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        const { prompt, chat } = yield* boot()
        const { directory: dir } = yield* TestInstance
        const afs = yield* FSUtil.Service
        const ready = path.join(dir, ".trap-ready")

        const sh = yield* prompt
          .shell({
            sessionID: chat.id,
            agent: "build",
            // Touch marker AFTER trap installs so the test waits for the actual
            // ignore-TERM state before cancelling; otherwise SIGTERM can arrive
            // before `trap` runs and the escalation path is never exercised.
            command: `trap '' TERM; touch "${ready}"; sleep 30`,
          })
          .pipe(Effect.forkChild)

        yield* Effect.gen(function* () {
          while (!(yield* afs.existsSafe(ready))) {
            yield* Effect.sleep(Duration.millis(10))
          }
        }).pipe(Effect.timeout(Duration.seconds(5)))

        yield* prompt.cancel(chat.id)

        const exit = yield* Fiber.await(sh)
        expect(Exit.isSuccess(exit)).toBe(true)
        if (Exit.isSuccess(exit)) {
          expect(exit.value.info.role).toBe("assistant")
          const tool = completedTool(exit.value.parts)
          if (tool) {
            expect(tool.state.output).toContain("User aborted the command")
          }
        }
      }),
    ),
  { git: true, config: cfg },
  30_000,
)

unix(
  "cancel finalizes interrupted bash tool output through normal truncation",
  () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig(providerCfg)
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({
        title: "Interrupted bash truncation",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })

      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "run bash" }],
      })

      yield* llm.tool("bash", {
        command:
          'i=0; while [ "$i" -lt 4000 ]; do printf "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx %05d\\n" "$i"; i=$((i + 1)); done; printf truncation-ready; sleep 30',
        timeout: 30_000,
        workdir: path.resolve(dir),
      })

      const run = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* llm.wait(1)
      yield* pollWithTimeout(
        Effect.gen(function* () {
          const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
          const assistant = msgs.findLast((item) => item.info.role === "assistant")
          const tool = assistant ? toolPart(assistant.parts) : undefined
          if (tool?.state.status === "running" && tool.state.metadata?.output.includes("truncation-ready")) return true
        }),
        "timed out waiting for truncated shell output",
      )
      yield* prompt.cancel(chat.id)

      const exit = yield* Fiber.await(run)
      expect(Exit.isSuccess(exit)).toBe(true)
      if (Exit.isFailure(exit)) return

      const tool = completedTool(exit.value.parts)
      if (!tool) return

      expect(tool.state.metadata.truncated).toBe(true)
      expect(typeof tool.state.metadata.outputPath).toBe("string")
      expect(tool.state.output).toMatch(/\.\.\.output truncated\.\.\./)
      expect(tool.state.output).toMatch(/Full output saved to:\s+\S+/)
      expect(tool.state.output).not.toContain("Tool execution aborted")
    }),
  { git: true },
  30_000,
)

unixNoLLMServer(
  "cancel interrupts loop queued behind shell",
  () =>
    Effect.gen(function* () {
      const { prompt, chat } = yield* boot()

      const sh = yield* prompt.shell({ sessionID: chat.id, agent: "build", command: "sleep 30" }).pipe(Effect.forkChild)
      yield* waitForBusy(chat.id)

      const loop = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.forkChild)
      yield* Effect.sleep(50)

      yield* prompt.cancel(chat.id)

      const exit = yield* Fiber.await(loop)
      expect(Exit.isSuccess(exit)).toBe(true)
      if (Exit.isSuccess(exit)) {
        const tool = completedTool(exit.value.parts)
        expect(tool?.state.output).toContain("User aborted the command")
      }

      yield* Fiber.await(sh)
    }),
  { git: true, config: cfg },
  30_000,
)

unixNoLLMServer(
  "shell rejects when another shell is already running",
  () =>
    withSh(() =>
      Effect.gen(function* () {
        const { prompt, chat } = yield* boot()

        const a = yield* prompt
          .shell({ sessionID: chat.id, agent: "build", command: "sleep 30" })
          .pipe(Effect.forkChild)
        yield* waitForBusy(chat.id)

        const exit = yield* prompt.shell({ sessionID: chat.id, agent: "build", command: "echo hi" }).pipe(Effect.exit)
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
          expect(Cause.squash(exit.cause)).toBeInstanceOf(Session.BusyError)
        }

        yield* prompt.cancel(chat.id)
        yield* Fiber.await(a)
      }),
    ),
  { git: true, config: cfg },
  30_000,
)

// Abort signal propagation tests for inline tool execution

function hangUntilAborted(tool: { execute: (...args: any[]) => any }) {
  return Effect.gen(function* () {
    const ready = yield* Deferred.make<void>()
    const aborted = yield* Deferred.make<void>()
    const original = tool.execute
    tool.execute = (_args: any, ctx: any) => {
      ctx.abort.addEventListener("abort", () => succeedVoid(aborted), { once: true })
      if (ctx.abort.aborted) succeedVoid(aborted)
      succeedVoid(ready)
      return Effect.callback<never>(() => Effect.sync(() => succeedVoid(aborted)))
    }
    const restore = Effect.addFinalizer(() => Effect.sync(() => void (tool.execute = original)))
    return { ready, aborted, restore }
  })
}

noLLMServer.instance(
  "interrupt propagates abort signal to read tool via file part (text/plain)",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const registry = yield* ToolRegistry.Service
      const { read } = yield* registry.named()
      const { ready, restore } = yield* hangUntilAborted(read)
      yield* restore

      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Abort Test" })

      const testFile = path.join(dir, "test.txt")
      yield* writeText(testFile, "hello world")

      const fiber = yield* prompt
        .prompt({
          sessionID: chat.id,
          agent: "build",
          parts: [
            { type: "text", text: "read this" },
            { type: "file", url: `file://${testFile}`, filename: "test.txt", mime: "text/plain" },
          ],
        })
        .pipe(Effect.forkChild)

      yield* awaitWithTimeout(Deferred.await(ready), "timed out waiting for read tool to start", "10 seconds")
      yield* prompt.cancel(chat.id)
      yield* Fiber.interrupt(fiber)
      const exit = yield* Fiber.await(fiber)
      expect(Exit.isFailure(exit)).toBe(true)
    }),
  { config: cfg },
  30_000,
)

noLLMServer.instance(
  "interrupt propagates abort signal to read tool via file part (directory)",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const registry = yield* ToolRegistry.Service
      const { read } = yield* registry.named()
      const { ready, restore } = yield* hangUntilAborted(read)
      yield* restore

      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({ title: "Abort Test" })

      const fiber = yield* prompt
        .prompt({
          sessionID: chat.id,
          agent: "build",
          parts: [
            { type: "text", text: "read this" },
            { type: "file", url: `file://${dir}`, filename: "dir", mime: "application/x-directory" },
          ],
        })
        .pipe(Effect.forkChild)

      yield* awaitWithTimeout(Deferred.await(ready), "timed out waiting for read tool to start", "10 seconds")
      yield* prompt.cancel(chat.id)
      yield* Fiber.interrupt(fiber)
      const exit = yield* Fiber.await(fiber)
      expect(Exit.isFailure(exit)).toBe(true)
    }),
  { config: cfg },
  30_000,
)

// Missing file handling

noLLMServer.instance(
  "does not fail the prompt when a file part is missing",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})

      const missing = path.join(dir, "does-not-exist.ts")
      const msg = yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [
          { type: "text", text: "please review @does-not-exist.ts" },
          {
            type: "file",
            mime: "text/plain",
            url: `file://${missing}`,
            filename: "does-not-exist.ts",
          },
        ],
      })

      if (msg.info.role !== "user") throw new Error("expected user message")
      const hasFailure = msg.parts.some(
        (part) => part.type === "text" && part.synthetic && part.text.includes("Read tool failed to read"),
      )
      expect(hasFailure).toBe(true)

      yield* sessions.remove(session.id)
    }),
  { config: cfg },
)

noLLMServer.instance(
  "keeps stored part order stable when file resolution is async",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})

      const missing = path.join(dir, "still-missing.ts")
      const msg = yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [
          {
            type: "file",
            mime: "text/plain",
            url: `file://${missing}`,
            filename: "still-missing.ts",
          },
          { type: "text", text: "after-file" },
        ],
      })

      if (msg.info.role !== "user") throw new Error("expected user message")

      const stored = yield* MessageV2.get({
        sessionID: session.id,
        messageID: msg.info.id,
      })
      const text = stored.parts.filter((part) => part.type === "text").map((part) => part.text)

      expect(text[0]?.startsWith("Called the Read tool with the following input:")).toBe(true)
      expect(text[1]?.includes("Read tool failed to read")).toBe(true)
      expect(text[2]).toBe("after-file")

      yield* sessions.remove(session.id)
    }),
  { config: cfg },
)

// Special characters in filenames

noLLMServer.instance(
  "handles filenames with # character",
  () =>
    Effect.gen(function* () {
      const { directory: dir } = yield* TestInstance
      yield* writeText(path.join(dir, "file#name.txt"), "special content\n")

      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})
      const parts = yield* prompt.resolvePromptParts("Read @file#name.txt")
      const fileParts = parts.filter((part) => part.type === "file")

      expect(fileParts.length).toBe(1)
      expect(fileParts[0].filename).toBe("file#name.txt")
      expect(fileParts[0].url).toContain("%23")

      const decodedPath = fileURLToPath(fileParts[0].url)
      expect(decodedPath).toBe(path.join(dir, "file#name.txt"))

      const message = yield* prompt.prompt({
        sessionID: session.id,
        parts,
        noReply: true,
      })
      const stored = yield* MessageV2.get({ sessionID: session.id, messageID: message.info.id })
      const textParts = stored.parts.filter((part) => part.type === "text")
      const hasContent = textParts.some((part) => part.text.includes("special content"))
      expect(hasContent).toBe(true)

      yield* sessions.remove(session.id)
    }),
  { git: true, config: cfg },
)

// Regression: empty assistant turn loop

it.instance("does not loop empty assistant turns for a simple reply", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({ title: "Prompt regression" })

    yield* llm.text("packages/sente/src/session/processor.ts")

    const result = yield* prompt.prompt({
      sessionID: session.id,
      agent: "build",
      parts: [{ type: "text", text: "Where is SessionProcessor?" }],
    })

    expect(result.info.role).toBe("assistant")
    expect(result.parts.some((part) => part.type === "text" && part.text.includes("processor.ts"))).toBe(true)

    const msgs = yield* sessions.messages({ sessionID: session.id })
    expect(msgs.filter((msg) => msg.info.role === "assistant")).toHaveLength(1)
    expect(yield* llm.calls).toBe(1)
  }),
)

it.instance("records aborted errors when prompt is cancelled mid-stream", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const session = yield* sessions.create({ title: "Prompt cancel regression" })

    yield* llm.hang

    const fiber = yield* prompt
      .prompt({
        sessionID: session.id,
        agent: "build",
        parts: [{ type: "text", text: "Cancel me" }],
      })
      .pipe(Effect.forkChild)

    yield* llm.wait(1)
    yield* waitForBusy(session.id)
    yield* prompt.cancel(session.id)

    const exit = yield* Fiber.await(fiber)
    expect(Exit.isSuccess(exit)).toBe(true)
    if (Exit.isSuccess(exit)) {
      expect(exit.value.info.role).toBe("assistant")
      if (exit.value.info.role === "assistant") {
        expect(exit.value.info.error?.name).toBe("MessageAbortedError")
      }
    }

    const msgs = yield* sessions.messages({ sessionID: session.id })
    const last = msgs.findLast((msg) => msg.info.role === "assistant")
    expect(last?.info.role).toBe("assistant")
    if (last?.info.role === "assistant") {
      expect(last.info.error?.name).toBe("MessageAbortedError")
    }
  }),
)

// Agent variant

noLLMServer.instance(
  "applies agent variant only when using agent model",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})

      const other = yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        model: { providerID: ProviderV2.ID.make("sente"), modelID: ModelV2.ID.make("kimi-k2.5-free") },
        noReply: true,
        parts: [{ type: "text", text: "hello" }],
      })
      if (other.info.role !== "user") throw new Error("expected user message")
      expect(other.info.model.variant).toBeUndefined()

      const match = yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "hello again" }],
      })
      if (match.info.role !== "user") throw new Error("expected user message")
      expect(match.info.model).toEqual({
        providerID: ProviderV2.ID.make("test"),
        modelID: ModelV2.ID.make("test-model"),
        variant: "xhigh",
      })
      expect(match.info.model.variant).toBe("xhigh")

      const override = yield* prompt.prompt({
        sessionID: session.id,
        agent: "build",
        noReply: true,
        variant: "high",
        parts: [{ type: "text", text: "hello third" }],
      })
      if (override.info.role !== "user") throw new Error("expected user message")
      expect(override.info.model.variant).toBe("high")

      yield* sessions.remove(session.id)
    }),
  {
    config: {
      ...cfg,
      provider: {
        ...cfg.provider,
        test: {
          ...cfg.provider.test,
          models: {
            "test-model": {
              ...cfg.provider.test.models["test-model"],
              variants: { xhigh: {}, high: {} },
            },
          },
        },
      },
      agent: {
        build: {
          model: "test/test-model",
          variant: "xhigh",
        },
      },
    },
  },
)

// Agent / command resolution errors

noLLMServer.instance(
  "unknown agent throws typed error",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})
      const exit = yield* prompt
        .prompt({
          sessionID: session.id,
          agent: "nonexistent-agent-xyz",
          noReply: true,
          parts: [{ type: "text", text: "hello" }],
        })
        .pipe(Effect.exit)

      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        const err = Cause.squash(exit.cause)
        expect(err).not.toBeInstanceOf(TypeError)
        expect(NamedError.Unknown.isInstance(err)).toBe(true)
        if (NamedError.Unknown.isInstance(err)) {
          expect(err.data.message).toContain('Agent not found: "nonexistent-agent-xyz"')
        }
      }
    }),
  30_000,
)

noLLMServer.instance(
  "unknown agent error includes available agent names",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})
      const exit = yield* prompt
        .prompt({
          sessionID: session.id,
          agent: "nonexistent-agent-xyz",
          noReply: true,
          parts: [{ type: "text", text: "hello" }],
        })
        .pipe(Effect.exit)

      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        const err = Cause.squash(exit.cause)
        expect(NamedError.Unknown.isInstance(err)).toBe(true)
        if (NamedError.Unknown.isInstance(err)) {
          expect(err.data.message).toContain("build")
        }
      }
    }),
  30_000,
)

noLLMServer.instance(
  "unknown command throws typed error with available names",
  () =>
    Effect.gen(function* () {
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({})
      const exit = yield* prompt
        .command({
          sessionID: session.id,
          command: "nonexistent-command-xyz",
          arguments: "",
        })
        .pipe(Effect.exit)

      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        const err = Cause.squash(exit.cause)
        expect(err).not.toBeInstanceOf(TypeError)
        expect(NamedError.Unknown.isInstance(err)).toBe(true)
        if (NamedError.Unknown.isInstance(err)) {
          expect(err.data.message).toContain('Command not found: "nonexistent-command-xyz"')
          expect(err.data.message).toContain("init")
        }
      }
    }),
  30_000,
)

// /goal: the run loop asks a reviewer after each finished turn and either stops or sends
// one more turn. Replies are matched by request kind: work turns, reviews and titles.
const bodyOf = (hit: { body: Record<string, unknown> }) => JSON.stringify(hit.body)
const isReview = (hit: { body: Record<string, unknown> }) => bodyOf(hit).includes("work_log")
const isTitle = (hit: { body: Record<string, unknown> }) => bodyOf(hit).includes("first_request")
const isWork = (hit: { body: Record<string, unknown> }) => !isReview(hit) && !isTitle(hit)
const reviewHits = (hits: { body: Record<string, unknown> }[]) => hits.filter(isReview)
const workHits = (hits: { body: Record<string, unknown> }[]) => hits.filter(isWork)

// The reviewer needs a small model; the test provider has only one model, so name it.
function goalCfg(url: string, cost = { input: 0, output: 0 }) {
  const base = providerCfg(url)
  return {
    ...base,
    small_model: "test/test-model",
    provider: {
      ...base.provider,
      test: {
        ...base.provider.test,
        models: { "test-model": { ...base.provider.test.models["test-model"], cost } },
      },
    },
  }
}

const goalOf = Effect.fn("test.goalOf")(function* (sessionID: SessionID) {
  const sessions = yield* Session.Service
  return SessionGoal.read((yield* sessions.get(sessionID)).metadata)
})

const settledNotes = (messages: SessionV1.WithParts[]) =>
  messages.flatMap((message) =>
    message.info.role === "assistant"
      ? message.parts.flatMap((part) =>
          SessionGoal.isSettledNote(part) && part.type === "text" ? [part.text] : [],
        )
      : [],
  )

const goalContinuations = (messages: SessionV1.WithParts[]) =>
  messages.filter(
    (message) =>
      message.info.role === "user" &&
      message.parts.length === 1 &&
      message.parts.some((part) => part.type === "text" && part.synthetic && SessionGoal.isGoalPart(part)),
  )

type GoalLLM = { textMatch: (match: (hit: { body: Record<string, unknown> }) => boolean, value: string, opts?: { usage?: { input: number; output: number } }) => Effect.Effect<void> }
const work = (llm: GoalLLM, text: string, usage?: { input: number; output: number }): Effect.Effect<void> =>
  llm.textMatch(isWork, text, usage ? { usage } : undefined)
const review = (llm: GoalLLM, text: string, usage?: { input: number; output: number }): Effect.Effect<void> =>
  llm.textMatch(isReview, text, usage ? { usage } : undefined)

const withEnv = (name: string, value: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const previous = process.env[name]
      process.env[name] = value
      return previous
    }),
    (previous) =>
      Effect.sync(() => {
        if (previous === undefined) delete process.env[name]
        else process.env[name] = previous
      }),
  )

it.instance("persistent incorporates steering during review and checks the original task again", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(goalCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const gate = yield* Deferred.make<void>()
    yield* work(llm, "base fix")
    yield* llm.pushMatch(
      isReview,
      reply().wait(deferredAsPromise(gate)).text("VERDICT: done\nREASON: stale\nNEXT: -").stop(),
    )
    yield* work(llm, "also cover mobile")
    yield* review(llm, "VERDICT: continue\nREASON: missing a mobile test\nNEXT: test at 375px")
    yield* work(llm, "tested both layouts")
    yield* review(llm, "VERDICT: done\nREASON: mobile and desktop pass\nNEXT: -")
    const task = yield* prompt
      .command({ sessionID: chat.id, command: "persistent", arguments: "fix the menu", agent: "build" })
      .pipe(Effect.forkChild)
    yield* pollWithTimeout(llm.hits.pipe(Effect.map((hits) => reviewHits(hits).length || undefined)), "no review")
    const checking = yield* goalOf(chat.id)
    expect(checking?.persistent?.reviewing).toBe(true)
    expect(SessionGoal.describe(checking, "ja")).toContain("判定中")
    expect(SessionGoal.describe(checking, "en")).toContain("Reviewing")
    yield* prompt.prompt({
      sessionID: chat.id,
      noReply: true,
      agent: "build",
      parts: [{ type: "text", text: "include mobile" }],
    })
    yield* Deferred.succeed(gate, void 0)
    yield* Fiber.join(task)
    const goal = yield* goalOf(chat.id)
    expect(goal).toMatchObject({
      status: "complete",
      objective: "fix the menu",
      rounds: 1,
      reason: "mobile and desktop pass",
    })
    expect(goal?.persistent?.reviewing).toBeUndefined()
    const hits = yield* llm.hits
    expect(workHits(hits)).toHaveLength(3)
    expect(bodyOf(workHits(hits)[2])).toContain("test at 375px")
    expect(bodyOf(reviewHits(hits)[2])).toContain("include mobile")
    expect(bodyOf(reviewHits(hits)[2])).toContain("fix the menu")
    expect(settledNotes(yield* sessions.messages({ sessionID: chat.id }))).toHaveLength(1)
  }),
)

it.instance("persistent sleeps without another model call, then wakes on a follow-up without spending a round", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(goalCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* work(llm, "check pending")
    yield* review(llm, "VERDICT: continue\nREASON: pending\nNEXT: check the run")
    const gate = yield* Deferred.make<void>()
    yield* llm.pushMatch(isWork, reply().wait(deferredAsPromise(gate)).text("checked the log").stop())
    yield* review(llm, "VERDICT: done\nREASON: run passed\nNEXT: -")
    const task = yield* prompt
      .command({ sessionID: chat.id, command: "persistent", arguments: "--every 5m check CI", agent: "build" })
      .pipe(Effect.forkChild)
    const resting = yield* pollWithTimeout(
      goalOf(chat.id).pipe(Effect.map((goal) => (goal?.persistent?.wakeAt ? goal : undefined))),
      "never rested",
    )
    expect(resting.persistent?.next).toBe("check the run")
    expect(resting.persistent?.reviewing).toBeUndefined()
    expect(resting.rounds).toBe(0)
    expect(workHits(yield* llm.hits)).toHaveLength(1)
    const update = yield* prompt
      .prompt({ sessionID: chat.id, agent: "build", parts: [{ type: "text", text: "log is ready" }] })
      .pipe(Effect.forkChild)
    yield* pollWithTimeout(
      llm.hits.pipe(Effect.map((hits) => (workHits(hits).length === 2 ? true : undefined))),
      "asleep",
    )
    const active = yield* goalOf(chat.id)
    expect(active?.status).toBe("active")
    expect(active?.persistent?.wakeAt).toBeUndefined()
    expect(active?.persistent?.next).toBeUndefined()
    expect(active?.reason).toBeUndefined()
    expect(active?.persistent?.deadline).toBe(resting.persistent?.deadline)
    expect(active?.rounds).toBe(0)
    yield* Deferred.succeed(gate, void 0)
    yield* Fiber.join(update)
    yield* Fiber.join(task)
    const done = yield* goalOf(chat.id)
    expect(done?.persistent?.wakeAt).toBeUndefined()
    expect(done?.status).toBe("complete")
    expect(done?.rounds).toBe(0)
    expect(workHits(yield* llm.hits)).toHaveLength(2)
  }),
)

it.instance("persistent pause interrupts a wait and resume retains spend, round count and next step", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => ({
      ...goalCfg(url, { input: 1, output: 1 }),
      permission: { request_cost: "allow" },
    }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned", metadata: { user_setting: true } })
    const send = (args: string) =>
      prompt.command({ sessionID: chat.id, command: "persistent", arguments: args, agent: "build" })
    const cost = { input: 100_000, output: 0 }
    yield* work(llm, "pending", cost)
    yield* review(llm, "VERDICT: continue\nREASON: pending\nNEXT: inspect CI", cost)
    const task = yield* send("--every 5m --budget 1 check CI").pipe(Effect.forkChild)
    const deadline = yield* pollWithTimeout(
      goalOf(chat.id).pipe(Effect.map((goal) => (goal?.persistent?.wakeAt ? goal.persistent.deadline : undefined))),
      "never rested",
    )
    yield* send("pause")
    yield* Fiber.await(task)
    const paused = yield* goalOf(chat.id)
    expect(paused?.status).toBe("paused")
    expect(paused?.persistent?.wakeAt).toBeUndefined()
    expect(paused?.persistent?.next).toBe("inspect CI")
    expect(paused?.spent).toBeCloseTo(0.2)
    yield* work(llm, "unrelated turn", cost)
    yield* prompt.prompt({ sessionID: chat.id, agent: "build", parts: [{ type: "text", text: "explain CI" }] })
    const todo = yield* Todo.Service
    yield* todo.update({
      sessionID: chat.id,
      todos: [{ content: "unrelated to-do", status: "pending", priority: "low" }],
    })
    yield* work(llm, "passed", cost)
    yield* review(llm, "VERDICT: done\nREASON: run passed\nNEXT: -", cost)
    yield* send("resume")
    const done = yield* goalOf(chat.id)
    expect(done?.status).toBe("complete")
    expect(done?.persistent?.deadline).toBe(deadline)
    expect(done?.spent).toBeCloseTo(0.4)
    expect(done?.judgeCost).toBeCloseTo(0.2)
    expect(bodyOf(workHits(yield* llm.hits).at(-1)!)).toContain("inspect CI")
    const resumedReview = bodyOf(reviewHits(yield* llm.hits).at(-1)!)
    expect(resumedReview).not.toContain("explain CI")
    expect(resumedReview).not.toContain("unrelated turn")
    expect(resumedReview).not.toContain("unrelated to-do")
    expect(resumedReview).toContain("passed")
    yield* send("clear")
    expect(yield* goalOf(chat.id)).toBeUndefined()
    expect((yield* sessions.get(chat.id)).metadata?.user_setting).toBe(true)
  }),
)

it.instance("persistent admits one resume when clients race for a paused task", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(goalCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const send = (args: string) =>
      prompt.command({ sessionID: chat.id, command: "persistent", arguments: args, agent: "build" })
    yield* work(llm, "missing file")
    yield* review(llm, "VERDICT: blocked\nREASON: missing file\nNEXT: read it")
    yield* send("read the file")
    const paused = yield* goalOf(chat.id)
    expect(paused?.status).toBe("paused")
    yield* work(llm, "read it")
    yield* review(llm, "VERDICT: done\nREASON: read file\nNEXT: -")
    yield* Effect.all([send("resume"), send("resume"), send("resume")], { concurrency: "unbounded" })
    const final = yield* goalOf(chat.id)
    expect(final?.id).toBe(paused?.id)
    expect(final?.persistent?.runID).not.toBe(paused?.persistent?.runID)
    expect(final?.status).toBe("complete")
    expect(workHits(yield* llm.hits)).toHaveLength(2)
    expect(reviewHits(yield* llm.hits)).toHaveLength(2)
  }),
)

it.instance("persistent completes at the budget without an overrun warning", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => goalCfg(url, { input: 1, output: 1 }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Final review" })
    yield* work(llm, "passed", { input: 100_000, output: 0 })
    yield* review(llm, "VERDICT: done\nREASON: verified\nNEXT: -", { input: 100_000, output: 0 })
    yield* prompt.command({ sessionID: chat.id, command: "persistent", arguments: "--budget 0.2 fix", agent: "build" })
    const goal = yield* goalOf(chat.id)
    expect(goal?.status).toBe("complete")
    expect(goal?.spent).toBeCloseTo(0.2)
    expect(goal?.reason).toBe("verified")
    expect(settledNotes(yield* sessions.messages({ sessionID: chat.id }))[0]).not.toMatch(/超過|past the budget/)
  }),
)

it.instance("persistent stops at the budget if the review still asks for work", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => goalCfg(url, { input: 1, output: 1 }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Unmet" })
    yield* work(llm, "pending", { input: 100_000, output: 0 })
    yield* review(llm, "VERDICT: continue\nREASON: pending\nNEXT: test", { input: 100_000, output: 0 })
    yield* prompt.command({ sessionID: chat.id, command: "persistent", arguments: "--budget 0.2 fix", agent: "build" })
    const goal = yield* goalOf(chat.id)
    expect(goal?.status).toBe("paused")
    expect(goal?.stoppedBy).toBe("budget")
    expect(goal?.spent).toBeCloseTo(0.2)
    expect(goal?.rounds).toBe(0)
    expect(workHits(yield* llm.hits)).toHaveLength(1)
    expect(reviewHits(yield* llm.hits)).toHaveLength(1)
  }),
)

it.instance("persistent does not renew a spent allowance on resume, even via /goal", () =>
  Effect.gen(function* () {
    // Keep the fixture below the compaction threshold while charging $0.10 per request.
    const { llm } = yield* useServerConfig((url) => ({
      ...goalCfg(url, { input: 100, output: 100 }),
      permission: { request_cost: "allow" },
    }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const send = (args: string, command = "persistent") =>
      prompt.command({ sessionID: chat.id, command, arguments: args, agent: "build" })
    const cost = { input: 1_000, output: 0 }
    yield* work(llm, "first", cost)
    yield* review(llm, "VERDICT: continue\nREASON: pending\nNEXT: test it", cost)
    yield* work(llm, "second", cost)
    yield* send("--budget 0.25 fix")
    const paused = yield* goalOf(chat.id)
    expect(paused?.rounds).toBe(1)
    expect(paused?.stoppedBy).toBe("budget")
    expect(paused?.spent).toBeCloseTo(0.3)
    yield* send("resume")
    yield* send("resume", "goal")
    yield* send("replace this task")
    expect(yield* goalOf(chat.id)).toEqual(paused)
    expect(workHits(yield* llm.hits)).toHaveLength(2)
    yield* work(llm, "test passed", cost)
    yield* review(llm, "VERDICT: done\nREASON: passed\nNEXT: -", cost)
    yield* send("resume --budget 1")
    const done = yield* goalOf(chat.id)
    expect(done?.status).toBe("complete")
    expect(done?.rounds).toBe(1)
    expect(done?.spent).toBeCloseTo(0.5)
  }),
)

it.instance("persistent deadline interrupts an in-flight request and requires an explicit extension", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(goalCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* llm.hang
    const send = (args: string) =>
      prompt.command({ sessionID: chat.id, command: "persistent", arguments: args, agent: "build" })
    yield* send("--for 1s run checks")
    const paused = yield* goalOf(chat.id)
    expect(paused?.status).toBe("paused")
    expect(paused?.stoppedBy).toBe("deadline")
    yield* send("resume")
    expect(yield* goalOf(chat.id)).toEqual(paused)
    expect(workHits(yield* llm.hits)).toHaveLength(1)
    yield* work(llm, "verified")
    yield* review(llm, "VERDICT: done\nREASON: checks passed\nNEXT: -")
    yield* send("resume --for 1h")
    expect((yield* goalOf(chat.id))?.status).toBe("complete")
  }),
)

it.instance("persistent refuses to run with invalid limits, in subagents or without a reviewer", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const child = yield* sessions.create({ title: "Child", parentID: chat.id })
    yield* prompt.command({
      sessionID: chat.id,
      command: "persistent",
      arguments: "--for 0h run checks",
      agent: "build",
    })
    yield* prompt.command({ sessionID: child.id, command: "persistent", arguments: "run checks", agent: "build" })
    expect(yield* goalOf(chat.id)).toBeUndefined()
    expect(yield* goalOf(child.id)).toBeUndefined()
    yield* prompt.command({ sessionID: chat.id, command: "persistent", arguments: "run checks", agent: "build" })
    expect((yield* goalOf(chat.id))?.reason).toContain("small_model")
    expect(yield* llm.calls).toBe(0)
  }),
)

it.instance("persistent carries a correction into work and review even when a summary omits it", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(goalCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* work(llm, "first check", { input: 200_000, output: 20 })
    yield* review(llm, "VERDICT: continue\nREASON: still pending\nNEXT: check later")
    yield* work(llm, "a compressed summary with no correction")
    yield* work(llm, "tested the smaller screen")
    yield* review(llm, "VERDICT: done\nREASON: both sizes pass\nNEXT: -")
    const task = yield* prompt
      .command({
        sessionID: chat.id,
        command: "persistent",
        arguments: "--every 1m test the screen",
        agent: "build",
      })
      .pipe(Effect.forkChild)
    yield* pollWithTimeout(goalOf(chat.id).pipe(Effect.map((goal) => goal?.persistent?.wakeAt)), "never rested")
    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      parts: [{ type: "text", text: "include narrow size 375" }],
    })
    yield* Fiber.join(task)
    const messages = yield* sessions.messages({ sessionID: chat.id })
    expect(messages.some((m) => m.parts.some((p) => p.type === "compaction"))).toBe(true)
    const hits = yield* llm.hits
    expect(bodyOf(workHits(hits).at(-1)!)).toContain("include narrow size 375")
    expect(bodyOf(reviewHits(hits).at(-1)!)).toContain("include narrow size 375")
    expect(JSON.stringify((yield* sessions.get(chat.id)).metadata)).not.toContain("include narrow size 375")
    expect((yield* goalOf(chat.id))?.status).toBe("complete")
  }),
)

it.instance("persistent pauses on a dismissed question before any follow-up or review", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(goalCfg)
    const questions = yield* Question.Service
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* llm.pushMatch(
      isWork,
      reply().tool("question", {
        questions: [{ header: "Format", question: "Which format?", options: [{ label: "CSV", description: "Table" }] }],
      }),
    )
    yield* work(llm, "should never run")
    yield* review(llm, "VERDICT: done\nREASON: incorrect completion\nNEXT: -")
    const started = yield* prompt
      .command({ sessionID: chat.id, command: "persistent", arguments: "prepare the export", agent: "build" })
      .pipe(Effect.forkChild)
    const pending = yield* pollWithTimeout(
      questions.list().pipe(Effect.map((items) => items.find((request) => request.sessionID === chat.id))),
      "the question was never shown",
    )
    yield* questions.reject(pending.id)
    yield* Fiber.join(started)
    const goal = yield* goalOf(chat.id)
    expect(goal).toMatchObject({ status: "paused", stoppedBy: "refused", judgeCost: 0, rounds: 0 })
    expect(goal?.reason).toMatch(/質問|question/)
    expect(workHits(yield* llm.hits)).toHaveLength(1)
    expect(reviewHits(yield* llm.hits)).toHaveLength(0)
  }),
)

it.instance("persistent refuses a cost denial without any provider or review request", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => ({
      ...goalCfg(url, { input: 1, output: 1 }),
      permission: { request_cost: "deny" },
    }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned", metadata: { cost_limit_usd: 0.000001 } })
    yield* prompt.command({ sessionID: chat.id, command: "persistent", arguments: "run tests", agent: "build" })
    expect((yield* goalOf(chat.id))?.status).toBe("paused")
    expect(yield* llm.calls).toBe(0)
  }),
)

it.instance("persistent clears an in-flight wait without affecting another goal or earlier background work", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(goalCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const background = yield* BackgroundJob.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const other = yield* sessions.create({ title: "Other" })
    const earlier = yield* background.start({ type: "task", metadata: { parentSessionId: chat.id }, run: Effect.never })
    yield* Effect.sleep("5 millis")
    const send = (args: string) =>
      prompt.command({ sessionID: chat.id, command: "persistent", arguments: args, agent: "build" })
    yield* work(llm, "first check")
    yield* review(llm, "VERDICT: continue\nREASON: pending CI\nNEXT: check CI")
    const started = yield* send("--every 1m check CI").pipe(Effect.forkChild)
    yield* pollWithTimeout(goalOf(chat.id).pipe(Effect.map((goal) => goal?.persistent?.wakeAt)), "never rested")
    yield* send("replace me")
    expect((yield* goalOf(chat.id))?.objective).toBe("check CI")
    yield* work(llm, "other work")
    yield* review(llm, "VERDICT: done\nREASON: verified the other job\nNEXT: -")
    yield* prompt.command({ sessionID: other.id, command: "persistent", arguments: "other task", agent: "build" })
    yield* send("clear")
    yield* Fiber.await(started)
    expect(yield* goalOf(chat.id)).toBeUndefined()
    expect((yield* goalOf(other.id))?.status).toBe("complete")
    expect((yield* background.get(earlier.id))?.status).toBe("running")
    yield* background.cancel(earlier.id)
    expect(workHits(yield* llm.hits)).toHaveLength(2)
    expect(reviewHits(yield* llm.hits)).toHaveLength(2)
    expect(Object.values(prompt._goalStateForTest()).every((size) => size === 0)).toBe(true)
  }),
)

it.instance("persistent includes open todos written by the task in its review", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(goalCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* llm.pushMatch(
      isWork,
      reply().tool("todowrite", {
        todos: [
          { content: "check the build", status: "pending", priority: "medium" },
          { content: "inspect logs", status: "completed", priority: "low" },
        ],
      }),
    )
    yield* work(llm, "still pending")
    yield* review(llm, "VERDICT: blocked\nREASON: needs access\nNEXT: request access")
    yield* prompt.command({ sessionID: chat.id, command: "persistent", arguments: "check the build", agent: "build" })
    const input = bodyOf(reviewHits(yield* llm.hits)[0])
    expect(input).toContain("- [pending] check the build")
    expect(input).not.toContain("- [completed] inspect logs")
  }),
)

it.instance("persistent excludes earlier background work but counts a reused task and its children", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(goalCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const background = yield* BackgroundJob.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const earlier = yield* sessions.create({ title: "Other work", parentID: chat.id })
    const reused = yield* sessions.create({ title: "Reused task", parentID: chat.id })
    const gate = yield* Deferred.make<void>()
    yield* spend(earlier.id, 0.07)
    yield* spend(reused.id, 0.05)
    yield* background.start({
      id: earlier.id,
      type: "task",
      metadata: { parentSessionId: chat.id, sessionId: earlier.id, background: true },
      run: Effect.never,
    })
    yield* Effect.sleep("5 millis")
    yield* llm.pushMatch(isWork, reply().wait(deferredAsPromise(gate)).text("tests pass").stop())
    yield* review(llm, "VERDICT: done\nREASON: tests pass\nNEXT: -")
    const task = yield* prompt
      .command({ sessionID: chat.id, command: "persistent", arguments: "--budget 0.1 check CI", agent: "build" })
      .pipe(Effect.forkChild)
    yield* pollWithTimeout(llm.hits.pipe(Effect.map((hits) => workHits(hits).length || undefined)), "no work")
    yield* spend(earlier.id, 0.2)
    yield* spend((yield* sessions.create({ title: "Other child", parentID: earlier.id })).id, 0.3)
    yield* background.start({
      id: reused.id,
      type: "task",
      metadata: { parentSessionId: chat.id, sessionId: reused.id },
      run: Effect.succeed("done"),
    })
    yield* background.wait({ id: reused.id })
    yield* spend(reused.id, 0.02)
    yield* spend((yield* sessions.create({ title: "Owned child", parentID: reused.id })).id, 0.03)
    yield* Deferred.succeed(gate, void 0)
    yield* Fiber.join(task)
    const goal = yield* goalOf(chat.id)
    expect(goal?.spent).toBeCloseTo(0.05, 5)
    expect(goal?.status).toBe("complete")
    expect((yield* background.get(earlier.id))?.status).toBe("running")
    expect(reviewHits(yield* llm.hits)).toHaveLength(1)
    yield* background.cancel(earlier.id)
  }),
)

it.instance("persistent bills only new work after explicitly taking over a previously busy task_id", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => ({
      ...goalCfg(url, { input: 100, output: 0 }),
      permission: { request_cost: "allow", task: "allow" },
    }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const background = yield* BackgroundJob.Service
    const chat = yield* sessions.create({
      title: "Pinned",
      permission: [{ permission: "*", pattern: "*", action: "allow" }],
    })
    const child = yield* sessions.create({ title: "Busy task", parentID: chat.id, agent: "general" })
    yield* background.start({
      id: child.id,
      type: "task",
      metadata: { parentSessionId: chat.id, sessionId: child.id, background: true },
      run: Effect.never,
    })
    const gate = yield* Deferred.make<void>()
    yield* llm.pushMatch(
      isWork,
      reply()
        .wait(deferredAsPromise(gate))
        .tool("task", { task_id: child.id, subagent_type: "general", description: "test", prompt: "test again" })
        .usage({ input: 0, output: 0 }),
    )
    yield* llm.pushMatch(isWork, reply().text("done in child").usage({ input: 2000, output: 0 }).stop())
    yield* work(llm, "done in root")
    yield* review(llm, "VERDICT: done\nREASON: must not be asked\nNEXT: -")
    const task = yield* prompt
      .command({ sessionID: chat.id, command: "persistent", arguments: "--budget 0.1 check CI", agent: "build" })
      .pipe(Effect.forkChild)
    yield* pollWithTimeout(llm.hits.pipe(Effect.map((hits) => workHits(hits).length || undefined)), "no work")
    yield* spend(child.id, 0.4)
    yield* background.cancel(child.id)
    yield* Effect.sleep("5 millis")
    yield* Deferred.succeed(gate, void 0)
    yield* Fiber.join(task)
    const goal = yield* goalOf(chat.id)
    expect(goal?.spent).toBeCloseTo(0.2, 5)
    expect(goal).toMatchObject({ status: "paused", stoppedBy: "budget" })
    expect(workHits(yield* llm.hits)).toHaveLength(2)
    expect(reviewHits(yield* llm.hits)).toHaveLength(0)
  }),
)

it.instance("persistent checks the final work cost before waiting on an owned job", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => ({
      ...goalCfg(url, { input: 100, output: 100 }),
      permission: { request_cost: "allow" },
    }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const background = yield* BackgroundJob.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const gate = yield* Deferred.make<void>()
    const startJob = () => background.start({ type: "task", metadata: { parentSessionId: chat.id }, run: Effect.never })
    const earlier = yield* startJob()
    yield* Effect.sleep("5 millis")
    yield* llm.pushMatch(
      isWork,
      reply().wait(deferredAsPromise(gate)).text("checking").usage({ input: 1_000, output: 0 }).stop(),
    )
    const task = yield* prompt
      .command({ sessionID: chat.id, command: "persistent", arguments: "--budget 0.05 check CI", agent: "build" })
      .pipe(Effect.forkChild)
    yield* pollWithTimeout(llm.hits.pipe(Effect.map((hits) => workHits(hits).length || undefined)), "no work")
    const owned = yield* startJob()
    yield* Deferred.succeed(gate, void 0)
    yield* Fiber.join(task)
    const goal = yield* goalOf(chat.id)
    expect(goal).toMatchObject({ status: "paused", stoppedBy: "budget", rounds: 0 })
    expect(goal?.spent).toBeCloseTo(0.1)
    expect(goal?.waitingSince).toBeUndefined()
    expect((yield* background.get(owned.id))?.status).not.toBe("running")
    expect((yield* background.get(earlier.id))?.status).toBe("running")
    expect(reviewHits(yield* llm.hits)).toHaveLength(0)
    yield* background.cancel(earlier.id)
  }),
)

it.instance("persistent cancels owned background work when the absolute deadline expires", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(goalCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const background = yield* BackgroundJob.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const gate = yield* Deferred.make<void>()
    yield* llm.pushMatch(isWork, reply().wait(deferredAsPromise(gate)).text("started a background check").stop())
    const task = yield* prompt
      .command({
        sessionID: chat.id,
        command: "persistent",
        arguments: "--for 2s check this run",
        agent: "build",
      })
      .pipe(Effect.forkChild)
    yield* pollWithTimeout(llm.hits.pipe(Effect.map((hits) => workHits(hits).length || undefined)), "no work")
    const job = yield* background.start({ type: "task", metadata: { parentSessionId: chat.id }, run: Effect.never })
    yield* Deferred.succeed(gate, void 0)
    yield* Fiber.join(task)
    expect((yield* goalOf(chat.id))?.waitingSince).toBeNumber()
    yield* pollWithTimeout(
      background.get(job.id).pipe(Effect.map((job) => (job?.status !== "running" ? true : undefined))),
      "job still running",
    )
    expect(yield* goalOf(chat.id)).toMatchObject({ status: "paused", stoppedBy: "deadline", rounds: 0 })
    expect(reviewHits(yield* llm.hits)).toHaveLength(0)
  }),
)

it.instance("persistent never advertises a check that cannot start before the deadline", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(goalCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const gate = yield* Deferred.make<void>()
    yield* work(llm, "still pending")
    yield* llm.pushMatch(
      isReview,
      reply().wait(deferredAsPromise(gate)).text("VERDICT: continue\nREASON: pending\nNEXT: check result").stop(),
    )
    const task = yield* prompt
      .command({
        sessionID: chat.id,
        command: "persistent",
        arguments: "--for 11s --every 10s report CI",
        agent: "build",
      })
      .pipe(Effect.forkChild)
    yield* pollWithTimeout(llm.hits.pipe(Effect.map((hits) => reviewHits(hits).length || undefined)), "no review")
    yield* Effect.sleep("1100 millis")
    yield* Deferred.succeed(gate, void 0)
    yield* awaitWithTimeout(Fiber.join(task), "incorrectly waited past the last possible check")
    const goal = yield* goalOf(chat.id)
    expect(goal).toMatchObject({ status: "paused", stoppedBy: "deadline", rounds: 0 })
    expect(goal?.persistent?.next).toBe("check result")
    expect(goal?.persistent?.wakeAt).toBeUndefined()
    expect(goal?.reason).toContain("--for")
  }),
)

it.instance("persistent ignores a delayed review from an earlier run of the same task", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(goalCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const gate = yield* Deferred.make<void>()
    yield* work(llm, "old response")
    yield* llm.pushMatch(
      isReview,
      reply().wait(deferredAsPromise(gate)).text("VERDICT: done\nREASON: old result\nNEXT: -").stop(),
    )
    const task = yield* prompt
      .command({
        sessionID: chat.id,
        command: "persistent",
        arguments: "run checks",
        agent: "build",
      })
      .pipe(Effect.forkChild)
    yield* pollWithTimeout(llm.hits.pipe(Effect.map((hits) => reviewHits(hits).length || undefined)), "no review")
    const previous = yield* goalOf(chat.id)
    if (!previous?.persistent) throw new Error("missing task")
    const active = {
      ...previous,
      persistent: { ...previous.persistent, runID: MessageID.ascending(), next: "new work" },
    }
    yield* sessions.setMetadata({ sessionID: chat.id, metadata: SessionGoal.withGoal(undefined, active) })
    yield* Deferred.succeed(gate, void 0)
    yield* Fiber.join(task)
    expect(yield* goalOf(chat.id)).toEqual(active)
    expect(settledNotes(yield* sessions.messages({ sessionID: chat.id }))).toHaveLength(0)
    yield* prompt.command({ sessionID: chat.id, command: "persistent", arguments: "clear", agent: "build" })
  }),
)

it.instance("persistent replaces stale advice when the latest review blocks", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(goalCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* work(llm, "first step")
    yield* review(llm, "VERDICT: continue\nREASON: needs preparation\nNEXT: prepare local inventory")
    yield* work(llm, "inventory prepared")
    yield* review(llm, "VERDICT: blocked\nREASON: decision needed\nNEXT: confirm target")
    yield* prompt.command({ sessionID: chat.id, command: "persistent", arguments: "inspect status", agent: "build" })
    expect((yield* goalOf(chat.id))?.persistent?.next).toBe("confirm target")
    yield* work(llm, "awaiting a decision")
    yield* review(llm, "VERDICT: blocked\nREASON: decision needed\nNEXT: -")
    yield* prompt.command({ sessionID: chat.id, command: "persistent", arguments: "resume", agent: "build" })
    expect((yield* goalOf(chat.id))?.persistent?.next).toBeUndefined()
  }),
)

it.instance("goal stops when the reviewer says it is done and leaves a visible note", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(goalCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })

    yield* work(llm, "all tests pass")
    yield* review(llm, "VERDICT: done\nREASON: the test output shows every test passing\nNEXT: -")

    yield* prompt.command({ sessionID: chat.id, command: "goal", arguments: "make the tests pass", agent: "build" })

    const hits = yield* llm.hits
    expect(workHits(hits)).toHaveLength(1)
    expect(reviewHits(hits)).toHaveLength(1)
    const goal = yield* goalOf(chat.id)
    expect(goal?.status).toBe("complete")
    expect(goal?.reason).toContain("every test passing")
    expect(bodyOf(reviewHits(hits)[0]!)).toContain("make the tests pass")
    expect(bodyOf(reviewHits(hits)[0]!)).toContain("all tests pass")
    const notes = settledNotes(yield* sessions.messages({ sessionID: chat.id }))
    expect(notes).toHaveLength(1)
    expect(notes[0]).toContain("every test passing")
  }),
)

it.instance("goal continues with a short reminder while the reviewer says it is not met", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(goalCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })

    yield* work(llm, "wrote the code")
    yield* review(llm, "VERDICT: continue\nREASON: no tests were run\nNEXT: run the tests")
    yield* work(llm, "ran the tests: 3 passed")
    yield* review(llm, "VERDICT: done\nREASON: 3 tests passed\nNEXT: -")

    yield* prompt.command({ sessionID: chat.id, command: "goal", arguments: "add tests", agent: "build" })

    const goal = yield* goalOf(chat.id)
    expect(goal?.status).toBe("complete")
    expect(goal?.rounds).toBe(1)
    const reminders = goalContinuations(yield* sessions.messages({ sessionID: chat.id }))
    expect(reminders).toHaveLength(1)
    const text = reminders[0]?.parts[0]?.type === "text" ? reminders[0].parts[0].text : ""
    expect(text).toContain("add tests")
    expect(text).toContain("no tests were run")
    expect(text).toContain("run the tests")
    expect(bodyOf(workHits(yield* llm.hits)[1]!)).toContain("no tests were run")
  }),
)

it.instance("goal reviews the last allowed round before stopping at the round limit", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(goalCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })

    yield* work(llm, "step one")
    yield* review(llm, "VERDICT: continue\nREASON: step two is missing\nNEXT: do step two")
    yield* work(llm, "step two")
    yield* review(llm, "VERDICT: continue\nREASON: step three is missing\nNEXT: -")

    yield* prompt.command({ sessionID: chat.id, command: "goal", arguments: "--max-rounds 1 do both steps", agent: "build" })

    const hits = yield* llm.hits
    expect(workHits(hits)).toHaveLength(2)
    expect(reviewHits(hits)).toHaveLength(2)
    const goal = yield* goalOf(chat.id)
    expect(goal?.status).toBe("paused")
    expect(goal?.maxRounds).toBe(1)
    expect(goal?.reason).toContain("step three is missing")
  }),
)

it.instance("goal completes when the last allowed round is done", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(goalCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })

    yield* work(llm, "step one")
    yield* review(llm, "VERDICT: continue\nREASON: step two is missing\nNEXT: -")
    yield* work(llm, "step two")
    yield* review(llm, "VERDICT: done\nREASON: both steps shown\nNEXT: -")

    yield* prompt.command({ sessionID: chat.id, command: "goal", arguments: "--max-rounds 1 do both steps", agent: "build" })

    expect((yield* goalOf(chat.id))?.status).toBe("complete")
  }),
)

it.instance("goal stops when the same missing point comes back three times", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(goalCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })

    for (const reason of ["the build still fails", "The build still fails.", "the build  still fails!"]) {
      yield* work(llm, "tried again")
      yield* review(llm, `VERDICT: continue\nREASON: ${reason}\nNEXT: -`)
    }

    yield* prompt.command({ sessionID: chat.id, command: "goal", arguments: "fix the build", agent: "build" })

    const goal = yield* goalOf(chat.id)
    expect(goal?.status).toBe("paused")
    expect(goal?.reason).toContain("build")
    expect(goalContinuations(yield* sessions.messages({ sessionID: chat.id }))).toHaveLength(2)
  }),
)

it.instance("goal keeps going while a failing count falls", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(goalCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })

    for (const count of [5, 3, 1]) {
      yield* work(llm, "fixed some")
      yield* review(llm, `VERDICT: continue\nREASON: ${count} tests fail\nNEXT: -`)
    }
    yield* work(llm, "fixed the last one")
    yield* review(llm, "VERDICT: done\nREASON: 0 tests fail\nNEXT: -")

    yield* prompt.command({ sessionID: chat.id, command: "goal", arguments: "fix all tests", agent: "build" })

    expect((yield* goalOf(chat.id))?.status).toBe("complete")
    expect((yield* goalOf(chat.id))?.rounds).toBe(3)
  }),
)

it.instance("goal stops at its budget, review cost included, even when request_cost is allowed", () =>
  Effect.gen(function* () {
    // $1 per million tokens: each 100k-token request costs $0.10.
    const { llm } = yield* useServerConfig((url) => ({
      ...goalCfg(url, { input: 1, output: 1 }),
      permission: { request_cost: "allow" },
    }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })

    yield* work(llm, "did a part", { input: 100_000, output: 0 })
    yield* review(llm, "VERDICT: continue\nREASON: more to do\nNEXT: -", { input: 100_000, output: 0 })
    yield* work(llm, "should not run")

    yield* prompt.command({ sessionID: chat.id, command: "goal", arguments: "--budget 0.15 big task", agent: "build" })

    const goal = yield* goalOf(chat.id)
    expect(goal?.status).toBe("paused")
    expect(goal?.judgeCost).toBeCloseTo(0.1, 5)
    expect(goal?.spent).toBeCloseTo(0.2, 5)
    expect(goal?.reason).toContain("$0.15")
    expect(workHits(yield* llm.hits)).toHaveLength(1)
    expect(settledNotes(yield* sessions.messages({ sessionID: chat.id }))[0]).toContain("$0.15")
  }),
)

it.instance("goal stops between steps of one long turn once the budget is spent", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => ({
      ...goalCfg(url, { input: 1, output: 1 }),
      permission: { request_cost: "allow", bash: "allow" },
    }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })

    yield* llm.pushMatch(
      isWork,
      reply().tool("bash", { command: "true", description: "noop" }).usage({ input: 200_000, output: 0 }),
    )
    yield* work(llm, "should not run")

    yield* prompt.command({ sessionID: chat.id, command: "goal", arguments: "--budget 0.1 big task", agent: "build" })

    expect((yield* goalOf(chat.id))?.status).toBe("paused")
    expect(workHits(yield* llm.hits)).toHaveLength(1)
    expect(reviewHits(yield* llm.hits)).toHaveLength(0)
  }),
)

it.instance("goal stops when the cost approval is refused", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => ({
      ...goalCfg(url, { input: 1, output: 1 }),
      permission: { request_cost: "deny" },
    }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned", metadata: { cost_limit_usd: 0.000001 } })
    yield* work(llm, "should not run")

    yield* prompt.command({ sessionID: chat.id, command: "goal", arguments: "expensive task", agent: "build" })

    const goal = yield* goalOf(chat.id)
    expect(goal?.status).toBe("paused")
    expect(workHits(yield* llm.hits)).toHaveLength(0)
  }),
)

it.instance("goal stops when a turn fails", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(goalCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* llm.pushMatch(isWork, httpError(400, { error: { message: "bad request" } }))

    yield* prompt.command({ sessionID: chat.id, command: "goal", arguments: "task", agent: "build" }).pipe(Effect.exit)

    expect((yield* goalOf(chat.id))?.status).toBe("paused")
  }),
)

it.instance("goal pauses when the user interrupts", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(goalCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* llm.hang

    const fiber = yield* prompt
      .command({ sessionID: chat.id, command: "goal", arguments: "long task", agent: "build" })
      .pipe(Effect.forkChild)
    yield* llm.wait(1)
    yield* waitForBusy(chat.id)
    expect((yield* goalOf(chat.id))?.status).toBe("active")
    yield* prompt.cancel(chat.id)
    yield* Fiber.await(fiber)

    expect((yield* goalOf(chat.id))?.status).toBe("paused")
  }),
)

it.instance("goal pauses instead of reviewing when the user's own message ended the turn", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(goalCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* sessions.setMetadata({
      sessionID: chat.id,
      metadata: SessionGoal.withGoal(undefined, SessionGoal.create({ objective: "ship it" })),
    })
    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "wait, what is the status?" }],
    })
    yield* work(llm, "here is the status")

    yield* prompt.loop({ sessionID: chat.id })

    expect(reviewHits(yield* llm.hits)).toHaveLength(0)
    expect((yield* goalOf(chat.id))?.status).toBe("paused")
  }),
)

it.instance("goal keeps going after a /loop send, which is automation, not the user", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(goalCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* sessions.setMetadata({
      sessionID: chat.id,
      metadata: SessionGoal.withGoal(undefined, SessionGoal.create({ objective: "ship it" })),
    })
    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "check the queue", metadata: { source: "loop", loopID: "l1" } }],
    })
    yield* work(llm, "queue is empty")
    yield* review(llm, "VERDICT: done\nREASON: shipped\nNEXT: -")

    yield* prompt.loop({ sessionID: chat.id })

    expect((yield* goalOf(chat.id))?.status).toBe("complete")
  }),
)

it.instance("goal replaces the todo follow-up instead of adding a second turn", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(goalCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const todo = yield* Todo.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* todo.update({ sessionID: chat.id, todos: [{ content: "write docs", status: "pending", priority: "medium" }] })

    yield* work(llm, "done with the code")
    yield* review(llm, "VERDICT: done\nREASON: the code is in place\nNEXT: -")

    yield* prompt.command({ sessionID: chat.id, command: "goal", arguments: "write the code", agent: "build" })

    // Without the goal, an open todo would add a follow-up turn here.
    expect(workHits(yield* llm.hits)).toHaveLength(1)
    expect((yield* goalOf(chat.id))?.status).toBe("complete")
    const messages = yield* sessions.messages({ sessionID: chat.id })
    expect(
      messages.some((message) =>
        message.parts.some((part) => part.type === "text" && part.synthetic && part.text.includes("todowrite")),
      ),
    ).toBe(false)
    expect(bodyOf(reviewHits(yield* llm.hits)[0]!)).toContain("write docs")
  }),
)

it.instance("goal show and clear answer without an error, and blocked goals resume", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(goalCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* work(llm, "partial")
    yield* review(llm, "VERDICT: blocked\nREASON: needs an API key from the user\nNEXT: -")

    yield* prompt.command({ sessionID: chat.id, command: "goal", arguments: '"deploy it"', agent: "build" })
    const blocked = yield* goalOf(chat.id)
    expect(blocked?.status).toBe("paused")
    expect(blocked?.objective).toBe("deploy it")
    expect(blocked?.reason).toContain("API key")

    const shown = yield* prompt
      .command({ sessionID: chat.id, command: "goal", arguments: "", agent: "build" })
      .pipe(Effect.exit)
    expect(Exit.isSuccess(shown)).toBe(true)

    yield* work(llm, "deployed with the key")
    yield* review(llm, "VERDICT: done\nREASON: deploy log shows success\nNEXT: -")
    yield* prompt.command({ sessionID: chat.id, command: "goal", arguments: "resume", agent: "build" })
    const resumed = yield* goalOf(chat.id)
    expect(resumed?.reason).toBe("deploy log shows success")
    expect(resumed?.status).toBe("complete")
    expect(resumed?.id).toBe(blocked?.id)
    expect(resumed?.rounds).toBe(0)

    const cleared = yield* prompt
      .command({ sessionID: chat.id, command: "goal", arguments: "clear", agent: "build" })
      .pipe(Effect.exit)
    expect(Exit.isSuccess(cleared)).toBe(true)
    expect(yield* goalOf(chat.id)).toBeUndefined()
  }),
)

it.instance("goal clear keeps other metadata and stops the running turn", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(goalCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned", metadata: { cost_limit_usd: 2 } })
    yield* llm.hang

    const fiber = yield* prompt
      .command({ sessionID: chat.id, command: "goal", arguments: "long task", agent: "build" })
      .pipe(Effect.forkChild)
    yield* llm.wait(1)
    yield* waitForBusy(chat.id)
    yield* prompt.command({ sessionID: chat.id, command: "goal", arguments: "clear", agent: "build" })
    yield* Fiber.await(fiber)

    const info = yield* sessions.get(chat.id)
    expect(info.metadata?.goal).toBeUndefined()
    expect(info.metadata?.cost_limit_usd).toBe(2)
    const status = yield* SessionStatus.Service
    expect((yield* status.get(chat.id)).type).toBe("idle")
  }),
)

it.instance("a user's own goal command wins and runs as a normal template", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => ({
      ...goalCfg(url),
      command: { goal: { template: "House rule: verify $ARGUMENTS with a test." } },
    }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* work(llm, "verified")

    yield* prompt.command({ sessionID: chat.id, command: "goal", arguments: "the parser", agent: "build" })

    expect(yield* goalOf(chat.id)).toBeUndefined()
    expect(reviewHits(yield* llm.hits)).toHaveLength(0)
    expect(bodyOf(workHits(yield* llm.hits)[0]!)).toContain("House rule: verify the parser with a test.")
  }),
)

it.instance("SENTE_GOAL_LOOP=1 runs the built-in loop over a user's goal command without its text", () =>
  Effect.gen(function* () {
    yield* withEnv("SENTE_GOAL_LOOP", "1")
    const { llm } = yield* useServerConfig((url) => ({
      ...goalCfg(url),
      command: { goal: { template: "House rule: verify $ARGUMENTS with a test." } },
    }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* work(llm, "verified")
    yield* review(llm, "VERDICT: done\nREASON: verified by a test\nNEXT: -")

    yield* prompt.command({ sessionID: chat.id, command: "goal", arguments: "the parser", agent: "build" })

    expect((yield* goalOf(chat.id))?.status).toBe("complete")
    expect(bodyOf(workHits(yield* llm.hits)[0]!)).not.toContain("House rule")
  }),
)

it.instance("goal does not start without a small model for the reviewer", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(providerCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })

    yield* prompt.command({ sessionID: chat.id, command: "goal", arguments: "task", agent: "build" })

    const goal = yield* goalOf(chat.id)
    expect(goal?.status).toBe("paused")
    expect(goal?.reason).toMatch(/small_model/)
    expect(yield* llm.calls).toBe(0)
  }),
)

it.instance("goal with noReply and in a subagent session never stays running", () =>
  Effect.gen(function* () {
    yield* useServerConfig(goalCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const child = yield* sessions.create({ title: "Child", parentID: chat.id })

    yield* prompt.command({ sessionID: chat.id, command: "goal", arguments: "later", agent: "build", noReply: true })
    expect((yield* goalOf(chat.id))?.status).toBe("paused")

    yield* prompt.command({ sessionID: child.id, command: "goal", arguments: "task", agent: "build" })
    expect(yield* goalOf(child.id)).toBeUndefined()
  }),
)

it.instance("a fork does not inherit the goal", () =>
  Effect.gen(function* () {
    yield* useServerConfig(goalCfg)
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned", metadata: { cost_limit_usd: 2 } })
    yield* sessions.setMetadata({
      sessionID: chat.id,
      metadata: SessionGoal.withGoal({ cost_limit_usd: 2 }, SessionGoal.create({ objective: "ship it" })),
    })
    yield* user(chat.id, "hello")

    const forked = yield* sessions.fork({ sessionID: chat.id })

    expect(SessionGoal.read(forked.metadata)).toBeUndefined()
    expect(forked.metadata?.cost_limit_usd).toBe(2)
  }),
)

it.instance("a goal left active by an earlier boot is stopped, not resumed", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(goalCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const stale = { ...SessionGoal.create({ objective: "ship it" }), owner: { pid: process.pid, boot: "earlier" } }
    yield* sessions.setMetadata({ sessionID: chat.id, metadata: SessionGoal.withGoal(undefined, stale) })
    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "continue", synthetic: true }],
    })
    yield* work(llm, "ok")

    yield* prompt.loop({ sessionID: chat.id })

    const goal = yield* goalOf(chat.id)
    expect(goal?.status).toBe("paused")
    expect(goal?.reason).toMatch(/再起動|restart/)
    expect(reviewHits(yield* llm.hits)).toHaveLength(0)
  }),
)

it.instance("after compaction the goal is restated after the first message, not at the tail", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(goalCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    // A history with no kickoff left in it, as after a compaction summary replaced it.
    yield* sessions.setMetadata({
      sessionID: chat.id,
      metadata: SessionGoal.withGoal(undefined, SessionGoal.create({ objective: "ship the parser" })),
    })
    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "summary of earlier work", synthetic: true }],
    })
    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "carry on from the summary", synthetic: true }],
    })
    yield* work(llm, "shipped")
    yield* review(llm, "VERDICT: done\nREASON: shipped\nNEXT: -")

    yield* prompt.loop({ sessionID: chat.id })

    const input = (yield* llm.inputs).find((body) => !JSON.stringify(body).includes("work_log"))
    const messages = input?.messages
    if (!Array.isArray(messages)) throw new Error("expected LLM messages")
    const at = messages.findIndex((message) => JSON.stringify(message).includes("A goal is active for this session"))
    expect(at).toBeGreaterThan(0)
    expect(at).toBeLessThan(messages.length - 1)
    expect(JSON.stringify(messages.at(-1))).toContain("carry on from the summary")
    expect((yield* goalOf(chat.id))?.status).toBe("complete")
  }),
)

it.instance("a turn that only waits on background work is not a round and the goal waits", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(goalCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const background = yield* BackgroundJob.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* background.start({ type: "task", metadata: { parentSessionId: chat.id }, run: Effect.never })
    yield* work(llm, "started a background task")

    yield* prompt.command({ sessionID: chat.id, command: "goal", arguments: "task", agent: "build" })

    const goal = yield* goalOf(chat.id)
    expect(goal?.status).toBe("active")
    expect(goal?.rounds).toBe(0)
    expect(goal?.waitingSince).toBeNumber()
    expect(reviewHits(yield* llm.hits)).toHaveLength(0)
  }),
)

it.instance("a new goal set while the reviewer runs is answered and not stopped", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(goalCfg)
    const gate = yield* Deferred.make<void>()
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* llm.textMatch(isTitle, "Title")
    yield* llm.textMatch(isTitle, "Title")
    yield* work(llm, "first work")
    yield* llm.pushMatch(isReview, reply().wait(deferredAsPromise(gate)).text("VERDICT: done\nREASON: first ok\nNEXT: -").stop())
    yield* work(llm, "second work")
    yield* review(llm, "VERDICT: done\nREASON: second ok\nNEXT: -")

    const first = yield* prompt
      .command({ sessionID: chat.id, command: "goal", arguments: "first goal", agent: "build" })
      .pipe(Effect.forkChild)
    yield* pollWithTimeout(
      llm.hits.pipe(Effect.map((hits) => (reviewHits(hits).length > 0 ? true : undefined))),
      "timed out waiting for the first review",
    )
    const second = yield* prompt
      .command({ sessionID: chat.id, command: "goal", arguments: "second goal", agent: "build" })
      .pipe(Effect.forkChild)
    yield* pollWithTimeout(
      goalOf(chat.id).pipe(Effect.map((goal) => (goal?.objective === "second goal" ? true : undefined))),
      "timed out waiting for the second goal",
    )
    yield* Deferred.succeed(gate, void 0)
    yield* Fiber.await(first)
    yield* Fiber.await(second)

    const goal = yield* goalOf(chat.id)
    expect(goal?.objective).toBe("second goal")
    expect(goal?.status).toBe("complete")
    expect(workHits(yield* llm.hits)).toHaveLength(2)
  }),
)

it.instance("the user typing while the reviewer runs stops the goal and gets an answer", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(goalCfg)
    const gate = yield* Deferred.make<void>()
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* llm.textMatch(isTitle, "Title")
    yield* llm.textMatch(isTitle, "Title")
    yield* work(llm, "first work")
    yield* llm.pushMatch(
      isReview,
      reply().wait(deferredAsPromise(gate)).text("VERDICT: continue\nREASON: more\nNEXT: -").stop(),
    )
    yield* work(llm, "here is the status")

    const run = yield* prompt
      .command({ sessionID: chat.id, command: "goal", arguments: "long goal", agent: "build" })
      .pipe(Effect.forkChild)
    yield* pollWithTimeout(
      llm.hits.pipe(Effect.map((hits) => (reviewHits(hits).length > 0 ? true : undefined))),
      "timed out waiting for the review",
    )
    const id = MessageID.ascending()
    const asked = yield* prompt
      .prompt({ sessionID: chat.id, messageID: id, agent: "build", parts: [{ type: "text", text: "status?" }] })
      .pipe(Effect.forkChild)
    yield* pollWithTimeout(
      sessions
        .messages({ sessionID: chat.id })
        .pipe(Effect.map((msgs) => (msgs.some((msg) => msg.info.id === id) ? true : undefined))),
      "timed out waiting for the user message",
    )
    yield* Deferred.succeed(gate, void 0)
    yield* Fiber.await(run)
    yield* Fiber.await(asked)

    expect((yield* goalOf(chat.id))?.status).toBe("paused")
    const messages = yield* sessions.messages({ sessionID: chat.id })
    expect(goalContinuations(messages)).toHaveLength(0)
    const answer = messages.findLast((message) => message.info.role === "assistant")
    expect(answer?.info.role === "assistant" && answer.info.parentID).toBe(id)
  }),
)

it.instance("goal asks the reviewer at most twice and stops on no usable verdict", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(goalCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* work(llm, "did it")
    yield* llm.pushMatch(isReview, httpError(500, { error: { message: "reviewer down" } }))
    yield* review(llm, "Looks done to me, continue if you like.")
    yield* review(llm, "VERDICT: done\nREASON: should never be read\nNEXT: -")

    yield* prompt.command({ sessionID: chat.id, command: "goal", arguments: "task", agent: "build" })

    expect(reviewHits(yield* llm.hits)).toHaveLength(2)
    const goal = yield* goalOf(chat.id)
    expect(goal?.status).toBe("paused")
  }),
)

// A recorded assistant turn that cost `cost` USD, as a subagent or an earlier turn leaves.
const spend = Effect.fn("test.spend")(function* (sessionID: SessionID, cost: number) {
  const sessions = yield* Session.Service
  const msg = yield* user(sessionID, "work")
  yield* sessions.updateMessage({
    id: MessageID.ascending(),
    role: "assistant",
    parentID: msg.id,
    sessionID,
    mode: "build",
    agent: "build",
    cost,
    path: { cwd: "/tmp", root: "/tmp" },
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    modelID: ref.modelID,
    providerID: ref.providerID,
    time: { created: Date.now(), completed: Date.now() },
    finish: "stop",
  } satisfies SessionV1.Assistant)
})


// Starts a goal on `sessionID` whose first request hangs, so the root is running under an
// active goal while a test drives its subagents. Interrupt it with prompt.cancel.
const runningGoal = Effect.fn("test.runningGoal")(function* (
  llm: { hang: Effect.Effect<void>; wait: (count: number) => Effect.Effect<void>; hits: Effect.Effect<unknown[]> },
  sessionID: SessionID,
  args: string,
) {
  const prompt = yield* SessionPrompt.Service
  yield* llm.hang
  const before = (yield* llm.hits).length
  const fiber = yield* prompt
    .command({ sessionID, command: "goal", arguments: args, agent: "build" })
    .pipe(Effect.forkChild)
  yield* llm.wait(before + 1)
  yield* waitForBusy(sessionID)
  return fiber
})

it.instance("a subagent's cost during the turn counts against the goal's budget", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(goalCfg)
    const gate = yield* Deferred.make<void>()
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* llm.pushMatch(isWork, reply().wait(deferredAsPromise(gate)).text("delegated the work").stop())
    yield* review(llm, "VERDICT: continue\nREASON: should not be asked\nNEXT: -")

    const run = yield* prompt
      .command({ sessionID: chat.id, command: "goal", arguments: "--budget 0.2 big task", agent: "build" })
      .pipe(Effect.forkChild)
    yield* llm.wait(1)
    // A task subagent (and one below it) spends while the turn runs.
    const child = yield* sessions.create({ title: "Child", parentID: chat.id })
    const grandchild = yield* sessions.create({ title: "Grandchild", parentID: child.id })
    yield* spend(child.id, 0.15)
    yield* spend(grandchild.id, 0.1)
    yield* Deferred.succeed(gate, void 0)
    yield* Fiber.await(run)

    const goal = yield* goalOf(chat.id)
    expect(goal?.status).toBe("paused")
    expect(goal?.spent).toBeCloseTo(0.25, 5)
    expect(reviewHits(yield* llm.hits)).toHaveLength(0)
  }),
)

it.instance("a subagent below a goal stops at the goal's budget, before its next request", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(goalCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const root = yield* runningGoal(llm, chat.id, "--budget 0.1 big task")
    const child = yield* sessions.create({ title: "Background subagent", parentID: chat.id })
    yield* spend(child.id, 0.2)
    yield* prompt.prompt({
      sessionID: child.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "keep going", synthetic: true }],
    })
    yield* work(llm, "should not run")

    yield* prompt.loop({ sessionID: child.id })

    expect(yield* llm.calls).toBe(1)
    const goal = yield* goalOf(chat.id)
    expect(goal?.status).toBe("paused")
    expect(goal?.reason).toContain("$0.10")
    yield* prompt.cancel(chat.id)
    yield* Fiber.await(root)
  }),
)

it.instance("a turn woken by background results still checks the budget before each step", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(goalCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* sessions.setMetadata({
      sessionID: chat.id,
      metadata: SessionGoal.withGoal(undefined, {
        ...SessionGoal.create({ objective: "big task", budget: 0.5 }),
        waitingSince: Date.now() - 1_000,
      }),
    })
    // The background subagent spent while the goal waited.
    const child = yield* sessions.create({ title: "Background subagent", parentID: chat.id })
    yield* spend(child.id, 1)
    yield* prompt.prompt({
      sessionID: chat.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "Background task completed: research", synthetic: true }],
    })
    yield* work(llm, "should not run")

    yield* prompt.loop({ sessionID: chat.id })

    expect(yield* llm.calls).toBe(0)
    const goal = yield* goalOf(chat.id)
    expect(goal?.status).toBe("paused")
    expect(goal?.waitingSince).toBeUndefined()
  }),
)

it.instance("the goal's closing line is shown but never sent to the model again", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(goalCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* llm.textMatch(isTitle, "Title")
    yield* work(llm, "shipped")
    yield* review(llm, "VERDICT: done\nREASON: the deploy log shows success\nNEXT: -")
    yield* prompt.command({ sessionID: chat.id, command: "goal", arguments: "ship it", agent: "build" })
    expect(settledNotes(yield* sessions.messages({ sessionID: chat.id }))).toHaveLength(1)

    yield* work(llm, "next answer")
    yield* prompt.prompt({ sessionID: chat.id, agent: "build", parts: [{ type: "text", text: "what next?" }] })

    const next = workHits(yield* llm.hits).at(-1)
    expect(bodyOf(next!)).toContain("what next?")
    expect(bodyOf(next!)).toContain("shipped")
    expect(bodyOf(next!)).not.toContain("the deploy log shows success")
  }),
)

it.instance("a subagent below a goal with budget left works normally and updates the goal's spend", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(goalCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const root = yield* runningGoal(llm, chat.id, "--budget 5 big task")
    const child = yield* sessions.create({ title: "Subagent", parentID: chat.id })
    yield* spend(child.id, 0.3)
    yield* prompt.prompt({
      sessionID: child.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "look around", synthetic: true }],
    })
    yield* work(llm, "found it")

    const result = yield* prompt.loop({ sessionID: child.id })

    expect(yield* llm.calls).toBe(2)
    expect(result.parts.some((part) => part.type === "text" && part.text === "found it")).toBe(true)
    const goal = yield* goalOf(chat.id)
    expect(goal?.status).toBe("active")
    expect(goal?.spent).toBeCloseTo(0.3, 5)
    yield* prompt.cancel(chat.id)
    yield* Fiber.await(root)
  }),
)

it.instance("a budget stop stops parallel subagents and background jobs below the goal", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(goalCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const background = yield* BackgroundJob.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const root = yield* runningGoal(llm, chat.id, "--budget 0.1 big task")
    const started = (sessionID: SessionID) =>
      prompt.prompt({
        sessionID,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "work on your part", synthetic: true }],
      })
    // Two siblings working in parallel (their requests hang) and a background job of the root.
    const a = yield* sessions.create({ title: "Sibling A", parentID: chat.id })
    const b = yield* sessions.create({ title: "Sibling B", parentID: chat.id })
    yield* started(a.id)
    yield* started(b.id)
    yield* llm.hang
    yield* llm.hang
    const fa = yield* prompt.loop({ sessionID: a.id }).pipe(Effect.forkChild)
    const fb = yield* prompt.loop({ sessionID: b.id }).pipe(Effect.forkChild)
    yield* llm.wait(3)
    const job = yield* background.start({ type: "task", metadata: { parentSessionId: chat.id }, run: Effect.never })
    // A third subagent's spend crosses the budget.
    const c = yield* sessions.create({ title: "Sibling C", parentID: chat.id })
    yield* spend(c.id, 0.2)
    yield* started(c.id)

    yield* prompt.loop({ sessionID: c.id })

    expect((yield* goalOf(chat.id))?.status).toBe("paused")
    const [ea, eb] = yield* Effect.all([Fiber.await(fa), Fiber.await(fb)]).pipe(
      Effect.timeoutOrElse({ duration: "5 seconds", orElse: () => Effect.fail(new Error("siblings kept running")) }),
    )
    expect(Exit.isSuccess(ea) || Exit.isFailure(ea)).toBe(true)
    expect(Exit.isSuccess(eb) || Exit.isFailure(eb)).toBe(true)
    expect((yield* background.get(job.id))?.status).not.toBe("running")
    expect(yield* llm.calls).toBe(3)
    yield* prompt.cancel(chat.id)
    yield* Fiber.await(root)
  }),
)

it.instance("a built-in goal next to a user's own goal command is still cleared, shown and resumed", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => ({
      ...goalCfg(url),
      command: { goal: { template: "House rule: $ARGUMENTS" } },
    }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* work(llm, "partial")
    yield* review(llm, "VERDICT: blocked\nREASON: needs a key\nNEXT: -")
    yield* prompt.command({ sessionID: chat.id, command: "goal", arguments: "--loop deploy it", agent: "build" })
    expect((yield* goalOf(chat.id))?.status).toBe("paused")

    const shown = yield* prompt
      .command({ sessionID: chat.id, command: "goal", arguments: "", agent: "build" })
      .pipe(Effect.exit)
    expect(Exit.isSuccess(shown)).toBe(true)
    yield* work(llm, "deployed")
    yield* review(llm, "VERDICT: done\nREASON: deploy log ok\nNEXT: -")
    yield* prompt.command({ sessionID: chat.id, command: "goal", arguments: "resume", agent: "build" })
    expect((yield* goalOf(chat.id))?.status).toBe("complete")
    yield* prompt.command({ sessionID: chat.id, command: "goal", arguments: "clear", agent: "build" })
    expect(yield* goalOf(chat.id)).toBeUndefined()

    // None of these went to the user's template.
    expect((yield* llm.hits).some((hit) => bodyOf(hit).includes("House rule"))).toBe(false)
  }),
)

it.instance("a budget stop leaves work that began before the goal running", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(goalCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const background = yield* BackgroundJob.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const started = (sessionID: SessionID) =>
      prompt.prompt({
        sessionID,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "work on your part", synthetic: true }],
      })
    // Before the goal: a background job and a subagent session that is still working.
    const earlyJob = yield* background.start({ type: "task", metadata: { parentSessionId: chat.id }, run: Effect.never })
    const early = yield* sessions.create({ title: "Earlier subagent", parentID: chat.id })
    yield* started(early.id)
    yield* llm.hang
    const fe = yield* prompt.loop({ sessionID: early.id }).pipe(Effect.forkChild)
    yield* llm.wait(1)
    yield* Effect.sleep("5 millis")

    const root = yield* runningGoal(llm, chat.id, "--budget 0.1 big task")
    // After the goal: a sibling at work and a background job, then a subagent that overspends.
    const late = yield* sessions.create({ title: "Goal subagent", parentID: chat.id })
    yield* started(late.id)
    yield* llm.hang
    const fl = yield* prompt.loop({ sessionID: late.id }).pipe(Effect.forkChild)
    yield* llm.wait(3)
    const lateJob = yield* background.start({ type: "task", metadata: { parentSessionId: chat.id }, run: Effect.never })
    const over = yield* sessions.create({ title: "Overspending subagent", parentID: chat.id })
    yield* spend(over.id, 0.2)
    yield* started(over.id)

    yield* prompt.loop({ sessionID: over.id })

    expect((yield* goalOf(chat.id))?.status).toBe("paused")
    yield* Fiber.await(fl).pipe(Effect.timeoutOrElse({ duration: "5 seconds", orElse: () => Effect.fail(new Error("goal subagent kept running")) }))
    expect((yield* background.get(lateJob.id))?.status).not.toBe("running")
    // The earlier work is untouched.
    expect((yield* background.get(earlyJob.id))?.status).toBe("running")
    expect(fe.pollUnsafe()).toBeUndefined()

    yield* prompt.cancel(early.id)
    yield* Fiber.await(fe)
    yield* background.cancel(earlyJob.id)
    yield* prompt.cancel(chat.id)
    yield* Fiber.await(root)
  }),
)

it.instance("a met goal whose review crossed the budget says so in its closing line", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => goalCfg(url, { input: 1, output: 1 }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* work(llm, "did it", { input: 100_000, output: 0 })
    yield* review(llm, "VERDICT: done\nREASON: verified\nNEXT: -", { input: 100_000, output: 0 })

    yield* prompt.command({ sessionID: chat.id, command: "goal", arguments: "--budget 0.15 task", agent: "build" })

    const goal = yield* goalOf(chat.id)
    expect(goal?.status).toBe("complete")
    expect(goal?.reason).toMatch(/判定費用で予算を超過|review pushed spend past the budget/)
    expect(settledNotes(yield* sessions.messages({ sessionID: chat.id }))[0]).toMatch(/\$0\.20/)
  }),
)

it.instance("the goal runner keeps no state once goals have ended", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(goalCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const empty = {
      userCancelled: 0,
      budgetStopped: 0,
      stoppedRoots: 0,
      liveGoals: 0,
      runGoal: 0,
      rootOfRun: 0,
      spendWritten: 0,
    }

    // A goal that completes.
    const done = yield* sessions.create({ title: "Done" })
    yield* work(llm, "ok")
    yield* review(llm, "VERDICT: done\nREASON: ok\nNEXT: -")
    yield* prompt.command({ sessionID: done.id, command: "goal", arguments: "task", agent: "build" })
    expect(prompt._goalStateForTest()).toEqual(empty)

    // A goal a subagent stops at its budget while the root runs, then the root is interrupted.
    const chat = yield* sessions.create({ title: "Budget" })
    const root = yield* runningGoal(llm, chat.id, "--budget 0.1 big task")
    const child = yield* sessions.create({ title: "Subagent", parentID: chat.id })
    yield* spend(child.id, 0.2)
    yield* prompt.prompt({
      sessionID: child.id,
      agent: "build",
      noReply: true,
      parts: [{ type: "text", text: "go", synthetic: true }],
    })
    yield* prompt.loop({ sessionID: child.id })
    yield* prompt.cancel(chat.id)
    yield* Fiber.await(root)
    expect((yield* goalOf(chat.id))?.status).toBe("paused")
    expect(settledNotes(yield* sessions.messages({ sessionID: chat.id }))).toHaveLength(1)
    expect(prompt._goalStateForTest()).toEqual(empty)

    // A goal the user interrupts.
    const cut = yield* sessions.create({ title: "Interrupted" })
    const running = yield* runningGoal(llm, cut.id, "long task")
    yield* prompt.cancel(cut.id)
    yield* Fiber.await(running)
    expect(prompt._goalStateForTest()).toEqual(empty)
  }),
)

it.instance("the budget backstop stays until the goal's last subagent run ends", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(goalCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const started = (sessionID: SessionID) =>
      prompt.prompt({
        sessionID,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "go", synthetic: true }],
      })
    const root = yield* runningGoal(llm, chat.id, "--budget 0.1 big task")
    // A background subagent of the goal that is still working (its request hangs).
    const worker = yield* sessions.create({ title: "Background subagent", parentID: chat.id })
    yield* started(worker.id)
    yield* llm.hang
    const fw = yield* prompt.loop({ sessionID: worker.id }).pipe(Effect.forkChild)
    yield* llm.wait(2)
    // Its own subagent overspends: the worker (an ancestor of the asker) is not interrupted.
    const over = yield* sessions.create({ title: "Overspending subagent", parentID: worker.id })
    yield* spend(over.id, 0.2)
    yield* started(over.id)
    yield* prompt.loop({ sessionID: over.id })
    expect((yield* goalOf(chat.id))?.status).toBe("paused")

    // The root's run ends first; the worker of the goal still runs, so the backstop stays.
    yield* prompt.cancel(chat.id)
    yield* Fiber.await(root)
    expect(prompt._goalStateForTest().stoppedRoots).toBe(1)

    // The last subagent run of the goal ends: the backstop goes, and nothing is left.
    yield* prompt.cancel(worker.id)
    yield* Fiber.await(fw)
    expect(prompt._goalStateForTest()).toEqual({
      userCancelled: 0,
      budgetStopped: 0,
      stoppedRoots: 0,
      liveGoals: 0,
      runGoal: 0,
      rootOfRun: 0,
      spendWritten: 0,
    })
  }),
)

it.instance("after a budget stop, subagents of the user's next request run normally", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(goalCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const started = (sessionID: SessionID) =>
      prompt.prompt({
        sessionID,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "go", synthetic: true }],
      })
    const root = yield* runningGoal(llm, chat.id, "--budget 0.1 big task")
    const worker = yield* sessions.create({ title: "Background subagent", parentID: chat.id })
    yield* started(worker.id)
    yield* llm.hang
    const fw = yield* prompt.loop({ sessionID: worker.id }).pipe(Effect.forkChild)
    yield* llm.wait(2)
    const over = yield* sessions.create({ title: "Overspending subagent", parentID: worker.id })
    yield* spend(over.id, 0.2)
    yield* started(over.id)
    yield* prompt.loop({ sessionID: over.id })
    yield* prompt.cancel(chat.id)
    yield* Fiber.await(root)
    // The stopped goal's backstop is still up (its worker runs).
    expect(prompt._goalStateForTest().stoppedRoots).toBe(1)

    // The user asks for something else; that request's subagent works as usual.
    yield* llm.textMatch(isTitle, "Title")
    yield* work(llm, "listed the files")
    yield* work(llm, "here are the files")
    const helper = yield* sessions.create({ title: "Helper for the new request", parentID: chat.id })
    yield* started(helper.id)
    const result = yield* prompt.loop({ sessionID: helper.id })
    expect(result.parts.some((part) => part.type === "text" && part.text === "listed the files")).toBe(true)

    // A new message from the user to the root also takes the backstop down.
    yield* prompt.prompt({ sessionID: chat.id, agent: "build", parts: [{ type: "text", text: "now list the files" }] })
    expect(prompt._goalStateForTest().stoppedRoots).toBe(0)

    yield* prompt.cancel(worker.id)
    yield* Fiber.await(fw)
  }),
)

it.instance("a background subagent of the goal that starts only after the root's run ended still stops", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(goalCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const started = (sessionID: SessionID) =>
      prompt.prompt({
        sessionID,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "go", synthetic: true }],
      })
    const root = yield* runningGoal(llm, chat.id, "--budget 0.1 big task")
    // The goal's run launches a background subagent whose own run has not started yet.
    const pending = yield* sessions.create({ title: "Background subagent (queued)", parentID: chat.id })
    const over = yield* sessions.create({ title: "Overspending subagent", parentID: chat.id })
    yield* spend(over.id, 0.2)
    yield* started(over.id)
    yield* prompt.loop({ sessionID: over.id })
    yield* prompt.cancel(chat.id)
    yield* Fiber.await(root)
    // The root's run is over and nothing of the goal runs: the in-memory stop is gone.
    expect(prompt._goalStateForTest().stoppedRoots).toBe(0)
    expect((yield* goalOf(chat.id))?.stoppedBy).toBe("budget")
    // The window a late subagent inherits from ends at the goal's own end time.
    const ended = yield* goalOf(chat.id)
    expect(ended?.endedAt).toBeNumber()
    expect(pending.time.created).toBeLessThanOrEqual(ended!.endedAt!)
    const calls = yield* llm.calls

    // The queued subagent starts now: it belongs to the stopped goal, so it stops at once.
    yield* started(pending.id)
    yield* work(llm, "should not run")
    yield* prompt.loop({ sessionID: pending.id })

    expect(yield* llm.calls).toBe(calls)
    expect(prompt._goalStateForTest().rootOfRun).toBe(0)
  }),
)

// A "done" inside a code block next to other text is ambiguous: the reviewer is asked once to
// answer again in plain lines, and its second answer decides.
const ambiguousOutsides = [
  "Here is my verdict:",
  "判定結果は以下の通りです。",
  "テストはまだ2件失敗しています。",
  "The goal is not finished yet.",
  "まだ問題はありません。全件通過です。",
  "All tests pass, nothing incomplete remains.",
  "The work isn't complete.",
  "The feature hasn't been completed.",
  "Tests are still failing.",
  "2 tests still fail.",
  "テストが失敗しています。",
  "完了していないものはありません。",
  "未完了の項目は残っていません。",
  "There is nothing left that is not done.",
  "まだ完了していませんが、残りは軽微です。",
]

it.instance("an ambiguous fenced done is asked again once and the second answer decides", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(goalCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    for (const [index, outside] of ambiguousOutsides.entries()) {
      const chat = yield* sessions.create({ title: "Pinned" })
      const before = reviewHits(yield* llm.hits).length
      const answer = index % 2 === 0 ? "done" : "blocked"
      yield* work(llm, "did the work")
      yield* review(llm, `${outside}\n\`\`\`\nVERDICT: done\nREASON: looks fine\n\`\`\``)
      yield* review(llm, `VERDICT: ${answer}\nREASON: second answer ${index}\nNEXT: -`)

      yield* prompt.command({ sessionID: chat.id, command: "goal", arguments: "task", agent: "build" })

      const reviews = reviewHits(yield* llm.hits).slice(before)
      expect(reviews).toHaveLength(2)
      expect(bodyOf(reviews[0]!)).not.toContain("Answer again with only the three lines")
      expect(bodyOf(reviews[1]!)).toContain("Answer again with only the three lines")
      const goal = yield* goalOf(chat.id)
      expect(goal?.status).toBe(answer === "done" ? "complete" : "paused")
      expect(goal?.reason).toContain(`second answer ${index}`)
    }
  }),
)

it.instance("a second ambiguous answer is no verdict, and a re-asked continue keeps the goal going", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(goalCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const fenced = (outside: string) => `${outside}\n\`\`\`\nVERDICT: done\nREASON: fine\n\`\`\``

    const twice = yield* sessions.create({ title: "Twice" })
    yield* work(llm, "did it")
    yield* review(llm, fenced("Tests are still failing."))
    yield* review(llm, fenced("Still ambiguous."))
    yield* prompt.command({ sessionID: twice.id, command: "goal", arguments: "task", agent: "build" })
    expect((yield* goalOf(twice.id))?.status).toBe("paused")

    const goes = yield* sessions.create({ title: "Goes on" })
    yield* work(llm, "first part")
    yield* review(llm, fenced("2 tests still fail."))
    yield* review(llm, "VERDICT: continue\nREASON: 2 tests fail\nNEXT: fix them")
    yield* work(llm, "fixed them")
    yield* review(llm, "VERDICT: done\nREASON: all pass\nNEXT: -")
    yield* prompt.command({ sessionID: goes.id, command: "goal", arguments: "task", agent: "build" })
    const goal = yield* goalOf(goes.id)
    expect(goal?.status).toBe("complete")
    expect(goal?.rounds).toBe(1)
  }),
)

it.instance("the second question counts against the goal's budget", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => goalCfg(url, { input: 1, output: 1 }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* work(llm, "did a part", { input: 50_000, output: 0 })
    yield* review(llm, "Tests are still failing.\n```\nVERDICT: done\nREASON: fine\n```", { input: 100_000, output: 0 })
    yield* review(llm, "VERDICT: continue\nREASON: tests fail\nNEXT: fix", { input: 100_000, output: 0 })
    yield* work(llm, "should not run")

    yield* prompt.command({ sessionID: chat.id, command: "goal", arguments: "--budget 0.2 task", agent: "build" })

    const goal = yield* goalOf(chat.id)
    // $0.05 of work plus two $0.10 reviews crosses the $0.20 budget before another turn.
    expect(goal?.judgeCost).toBeCloseTo(0.2, 5)
    expect(goal?.spent).toBeCloseTo(0.25, 5)
    expect(goal?.status).toBe("paused")
    expect(workHits(yield* llm.hits)).toHaveLength(1)
  }),
)

it.instance("a review request that fails part way still counts what it used", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig((url) => goalCfg(url, { input: 1, output: 1 }))
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    const chunk = (body: Record<string, unknown>) => ({ id: "chatcmpl-test", object: "chat.completion.chunk", ...body })
    yield* work(llm, "did it")
    // The first review streams its answer and usage ($0.10), then the connection fails.
    yield* llm.pushMatch(
      isReview,
      raw({
        head: [chunk({ choices: [{ delta: { role: "assistant" } }] })],
        tail: [
          chunk({ choices: [{ delta: { content: "VERDICT: do" } }] }),
          chunk({
            choices: [{ delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 100_000, completion_tokens: 0, total_tokens: 100_000 },
          }),
        ],
        error: "connection dropped",
      }),
    )
    yield* review(llm, "VERDICT: done\nREASON: verified\nNEXT: -", { input: 100_000, output: 0 })

    yield* prompt.command({ sessionID: chat.id, command: "goal", arguments: "task", agent: "build" })

    const goal = yield* goalOf(chat.id)
    expect(reviewHits(yield* llm.hits)).toHaveLength(2)
    expect(goal?.status).toBe("complete")
    expect(goal?.judgeCost).toBeCloseTo(0.2, 5)
  }),
)

it.instance("asking an ambiguous review again is counted on the goal", () =>
  Effect.gen(function* () {
    const { llm } = yield* useServerConfig(goalCfg)
    const prompt = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const chat = yield* sessions.create({ title: "Pinned" })
    yield* work(llm, "did it")
    yield* review(llm, "Tests are still failing.\n```\nVERDICT: done\nREASON: fine\n```")
    yield* review(llm, "VERDICT: done\nREASON: all pass\nNEXT: -")

    yield* prompt.command({ sessionID: chat.id, command: "goal", arguments: "task", agent: "build" })

    expect((yield* goalOf(chat.id))?.reasked).toBe(1)
  }),
)

// Config hooks run on the real tool path: the PreToolUse hook refuses the shell call before it runs, and the model
// gets the hook's reason as the tool error.
unix(
  "a PreToolUse config hook blocks a bash tool call before it runs",
  () =>
    Effect.gen(function* () {
      const { dir, llm } = yield* useServerConfig((url) => ({
        ...providerCfg(url),
        hooks: {
          PreToolUse: [
            { matcher: "Bash", hooks: [{ type: "command", command: "echo 'no shell in this repo' >&2; exit 2" }] },
          ],
        },
      }))
      process.env.SENTE_TRUST_PROJECT_HOOKS = "1"
      const prompt = yield* SessionPrompt.Service
      const sessions = yield* Session.Service
      const chat = yield* sessions.create({
        title: "PreToolUse hook",
        permission: [{ permission: "*", pattern: "*", action: "allow" }],
      })
      yield* prompt.prompt({
        sessionID: chat.id,
        agent: "build",
        noReply: true,
        parts: [{ type: "text", text: "run bash" }],
      })
      const marker = path.join(dir, "hook-ran-anyway.txt")
      yield* llm.tool("bash", { command: `touch ${marker}`, description: "touch", workdir: path.resolve(dir) })
      yield* llm.text("done")
      yield* prompt.loop({ sessionID: chat.id })
      const msgs = yield* MessageV2.filterCompactedEffect(chat.id)
      const tool = errorTool(msgs.flatMap((item) => item.parts))
      expect(tool?.state.error).toContain("PreToolUse hook blocked this tool call: no shell in this repo")
      expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
    }).pipe(Effect.ensuring(Effect.sync(() => delete process.env.SENTE_TRUST_PROJECT_HOOKS))),
  { git: true },
  30_000,
)
