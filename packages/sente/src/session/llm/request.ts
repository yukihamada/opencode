import { PermissionV1 } from "@sente-ai/core/v1/permission"
import type { ConfigV1 } from "@sente-ai/core/v1/config/config"
import type { Auth } from "@/auth"
import { SessionV1 } from "@sente-ai/core/v1/session"
import type { RuntimeFlags } from "@/effect/runtime-flags"
import { InstanceState } from "@/effect/instance-state"
import { Permission } from "@/permission"
import type { Agent } from "@/agent/agent"
import type { MessageV2 } from "../message-v2"
import type { Provider } from "@/provider/provider"
import { ProviderTransform } from "@/provider/transform"
import { SystemPrompt } from "../system"
import { DataPolicy } from "@/config/data-policy"
import { SessionEscalation } from "../escalation"
import { InstallationVersion } from "@sente-ai/core/installation/version"
import { Effect, Record } from "effect"
import { jsonSchema, tool as aiTool, type ModelMessage, type Tool } from "ai"
import type { Plugin } from "@/plugin"
import { mergeDeep } from "remeda"

const USER_AGENT = `sente/${InstallationVersion}`

type PrepareInput = {
  readonly user: SessionV1.User
  readonly sessionID: string
  readonly parentSessionID?: string
  readonly model: Provider.Model
  readonly agent: Agent.Info
  readonly permission?: PermissionV1.Ruleset
  readonly system: string[]
  readonly messages: ModelMessage[]
  readonly small?: boolean
  /** Caps the model's output for this call (e.g. short /btw answers). */
  readonly maxOutputTokens?: number
  readonly tools: Record<string, Tool>
  readonly provider: Provider.Info
  readonly auth: Auth.Info | undefined
  readonly plugin: Plugin.Interface
  readonly flags: RuntimeFlags.Info
  readonly isWorkflow: boolean
  readonly dataPolicy?: ConfigV1.Info["dataPolicy"]
}

export type Prepared = {
  readonly system: string[]
  readonly messages: ModelMessage[]
  readonly tools: Record<string, Tool>
  readonly params: {
    readonly temperature?: number
    readonly topP?: number
    readonly topK?: number
    readonly maxOutputTokens?: number
    readonly options: Record<string, any>
  }
  readonly messageTransformOptions: Record<string, any>
  readonly headers: Record<string, string>
}

const mergeOptions = (target: Record<string, any>, source: Record<string, any> | undefined): Record<string, any> =>
  mergeDeep(target, source ?? {}) as Record<string, any>

export const prepare = Effect.fn("LLMRequestPrep.prepare")(function* (input: PrepareInput) {
  const isOpenaiOauth = input.provider.id === "openai" && input.auth?.type === "oauth"
  const system = [
    [
      ...(input.agent.prompt ? [input.agent.prompt] : SystemPrompt.provider(input.model)),
      ...input.system,
      ...(input.user.system ? [input.user.system] : []),
    ]
      .filter((x) => x)
      .join("\n"),
  ]

  const header = system[0]
  yield* input.plugin.trigger(
    "experimental.chat.system.transform",
    { sessionID: input.sessionID, model: input.model },
    { system },
  )
  if (system.length > 2 && system[0] === header) {
    const rest = system.slice(1)
    system.length = 0
    system.push(header, rest.join("\n"))
  }

  const variant =
    !input.small && input.model.variants && input.user.model.variant
      ? input.model.variants[input.user.model.variant]
      : {}
  const base = input.small
    ? ProviderTransform.smallOptions(input.model)
    : ProviderTransform.options({
        model: input.model,
        sessionID: input.sessionID,
        providerOptions: input.provider.options,
      })
  const options = mergeOptions(mergeOptions(mergeOptions(base, input.model.options), input.agent.options), variant)
  if (
    input.model.api.npm === "@ai-sdk/azure" &&
    (input.provider.options.useCompletionUrls || input.model.options.useCompletionUrls || options.useCompletionUrls)
  ) {
    delete options.reasoningSummary
    delete options.include
  }
  if (isOpenaiOauth) options.instructions = system.join("\n")

  let messages =
    isOpenaiOauth || input.isWorkflow
      ? input.messages
      : [
          ...system.map(
            (x): ModelMessage => ({
              role: "system",
              content: x,
            }),
          ),
          ...input.messages,
        ]

  if (input.dataPolicy && (input.dataPolicy.mode ?? "off") !== "off") {
    const result = DataPolicy.messages(messages, input.dataPolicy)
    if (result.warnings.length > 0) {
      yield* Effect.logWarning("data policy matched outbound prompt", {
        "session.id": input.sessionID,
        warnings: result.warnings,
      })
    }
    if (result.blocked) {
      return yield* Effect.fail(
        new DataPolicy.BlockedError({
          message: `Request blocked by dataPolicy: outbound prompt matched ${result.warnings.length} deny pattern(s)`,
          patterns: result.warnings,
        }),
      )
    }
    messages = result.messages
  }

  const params = yield* input.plugin.trigger(
    "chat.params",
    {
      sessionID: input.sessionID,
      agent: input.agent.name,
      model: input.model,
      provider: input.provider,
      message: input.user,
    },
    {
      temperature: input.model.capabilities.temperature
        ? (input.agent.temperature ?? ProviderTransform.temperature(input.model))
        : undefined,
      topP: input.agent.topP ?? ProviderTransform.topP(input.model),
      topK: ProviderTransform.topK(input.model),
      maxOutputTokens: Math.min(
        ProviderTransform.maxOutputTokens(input.model, input.flags.outputTokenMax),
        input.maxOutputTokens ?? Number.POSITIVE_INFINITY,
      ),
      options,
    },
  )

  const { headers } = yield* input.plugin.trigger(
    "chat.headers",
    {
      sessionID: input.sessionID,
      agent: input.agent.name,
      model: input.model,
      provider: input.provider,
      message: input.user,
    },
    {
      headers: {},
    },
  )

  const tools = resolveTools(input)
  // Codex parity: OpenAI Responses-family providers hardcode `strict: false`
  // on every function tool so MCP-sourced and dynamic schemas that don't
  // satisfy OpenAI's structured-outputs constraints still register.
  if (
    input.model.api.npm === "@ai-sdk/openai" ||
    input.model.api.npm === "@ai-sdk/azure" ||
    input.model.api.npm === "@ai-sdk/amazon-bedrock/mantle"
  ) {
    for (const key of Object.keys(tools)) tools[key] = { ...tools[key], strict: false }
  }
  if (
    input.model.providerID.includes("github-copilot") &&
    Object.keys(tools).length === 0 &&
    hasToolCalls(input.messages)
  ) {
    // Copilot needs a tools field when replaying prior tool calls, even if no tools are currently enabled.
    tools["_noop"] = aiTool({
      description: "Do not call this tool. It exists only for API compatibility and must never be invoked.",
      inputSchema: jsonSchema({
        type: "object",
        properties: {
          reason: { type: "string", description: "Unused" },
        },
      }),
      execute: async () => ({ output: "", title: "", metadata: {} }),
    })
  }

  if (input.model.providerID.startsWith("teai")) {
    const fitted = fitMedia(messages, REQUEST_MAX_BYTES - bytes(tools))
    if (fitted.omitted > 0)
      yield* Effect.logWarning("omitted media to fit the request size limit", {
        "session.id": input.sessionID,
        omitted: fitted.omitted,
      })
    messages = fitted.messages
  }

  const opencodeProjectID = input.model.providerID.startsWith("sente")
    ? (yield* InstanceState.context).project.id
    : undefined

  return {
    system,
    messages,
    tools: Object.fromEntries(Object.entries(tools).toSorted(([a], [b]) => a.localeCompare(b))),
    params,
    messageTransformOptions: options,
    headers: {
      "x-opencode-session-id": input.sessionID,
      ...(input.parentSessionID ? { "x-opencode-parent-session-id": input.parentSessionID } : {}),
      ...(input.model.providerID.startsWith("sente")
        ? {
            ...(opencodeProjectID ? { "x-sente-project": opencodeProjectID } : {}),
            "x-sente-session": input.sessionID,
            "x-sente-request": input.user.id,
            "x-sente-client": input.flags.client,
            "User-Agent": USER_AGENT,
          }
        : {
            "x-session-affinity": input.sessionID,
            "X-Session-Id": input.sessionID,
            "User-Agent": USER_AGENT,
          }),
      ...(input.parentSessionID ? { "x-parent-session-id": input.parentSessionID } : {}),
      ...input.model.headers,
      ...headers,
    },
  }
})

function resolveTools(input: Pick<PrepareInput, "tools" | "agent" | "permission" | "user">) {
  const disabled = Permission.disabled(
    Object.keys(input.tools),
    Permission.merge(input.agent.permission, input.permission ?? []),
  )
  return Record.filter(input.tools, (_, k) => input.user.tools?.[k] !== false && !disabled.has(k))
}

// teai fails every request over 1 MiB (see bodyDropped in provider/error.ts). Images stay in the history, so one
// more screenshot used to end the session for good. The gap to 1 MiB covers the wire format's extra escaping.
const REQUEST_MAX_BYTES = 900_000

function bytes(value: unknown) {
  return (SessionEscalation.requestTokens(value) ?? 0) * 3
}

/**
 * Replaces images and PDFs with a note until the messages fit in `limit` bytes: first those that could never fit,
 * then the oldest. Text is left alone; if it is too large by itself, compaction handles the rejected request.
 */
export function fitMedia(messages: ModelMessage[], limit: number) {
  const excess = bytes(messages) - limit
  if (excess <= 0) return { messages, omitted: 0 }
  const media = messages
    .flatMap((msg): object[] => {
      if (msg.role === "user" && Array.isArray(msg.content)) return msg.content.filter(isMediaPart)
      if (msg.role !== "tool") return []
      return msg.content.flatMap((part) =>
        part.type === "tool-result" && part.output.type === "content" ? part.output.value.filter(isMediaPart) : [],
      )
    })
    .map((part) => ({ part, size: bytes(part) }))
  const omit = new Set<object>()
  let remaining = excess
  for (const item of [...media.filter((x) => x.size > limit), ...media.filter((x) => x.size <= limit)]) {
    if (remaining <= 0) break
    omit.add(item.part)
    remaining -= item.size
  }
  const replace = <T extends object>(part: T) =>
    omit.has(part) ? { type: "text" as const, text: omittedNote(part) } : part
  return {
    omitted: omit.size,
    messages: messages.map((msg): ModelMessage => {
      if (msg.role === "user" && Array.isArray(msg.content)) return { ...msg, content: msg.content.map(replace) }
      if (msg.role !== "tool") return msg
      return {
        ...msg,
        content: msg.content.map((part) =>
          part.type === "tool-result" && part.output.type === "content"
            ? { ...part, output: { ...part.output, value: part.output.value.map(replace) } }
            : part,
        ),
      }
    }),
  }
}

function isMediaPart(part: { type: string }) {
  return ["file", "image", "media", "file-data", "image-data"].includes(part.type)
}

function omittedNote(part: object) {
  const name = "filename" in part && typeof part.filename === "string" ? `"${part.filename}"` : "An attachment"
  return `[${name} was left out: this conversation's attachments exceed the 1 MB request limit. If you still need it, make a smaller copy (for example a JPEG under 300 KB) and read that. Do not read the original again.]`
}

export function hasToolCalls(messages: ModelMessage[]): boolean {
  for (const msg of messages) {
    if (!Array.isArray(msg.content)) continue
    for (const part of msg.content) {
      if (part.type === "tool-call" || part.type === "tool-result") return true
    }
  }
  return false
}

export * as LLMRequestPrep from "./request"
