import { Config, ConfigProvider, Context, Effect, Layer, Option } from "effect"
import { ConfigService } from "@/effect/config-service"

const bool = (name: string) => Config.boolean(name).pipe(Config.withDefault(false))
const positiveInteger = (name: string) =>
  Config.number(name).pipe(
    Config.map((value) => (Number.isInteger(value) && value > 0 ? value : undefined)),
    Config.orElse(() => Config.succeed(undefined)),
  )
const experimental = bool("SENTE_EXPERIMENTAL")
const enabledByExperimental = (name: string) =>
  Config.all({ experimental, enabled: Config.boolean(name).pipe(Config.option) }).pipe(
    Config.map((flags) => Option.getOrElse(flags.enabled, () => flags.experimental)),
  )

export class Service extends ConfigService.Service<Service>()("@sente/RuntimeFlags", {
  autoShare: bool("SENTE_AUTO_SHARE"),
  pure: bool("SENTE_PURE"),
  disableDefaultPlugins: bool("SENTE_DISABLE_DEFAULT_PLUGINS"),
  disableEmbeddedWebUi: bool("SENTE_DISABLE_EMBEDDED_WEB_UI"),
  disableExternalSkills: bool("SENTE_DISABLE_EXTERNAL_SKILLS"),
  disableLspDownload: bool("SENTE_DISABLE_LSP_DOWNLOAD"),
  disableClaudeCodePrompt: Config.all({
    broad: bool("SENTE_DISABLE_CLAUDE_CODE"),
    direct: bool("SENTE_DISABLE_CLAUDE_CODE_PROMPT"),
  }).pipe(Config.map((flags) => flags.broad || flags.direct)),
  disableClaudeCodeSkills: Config.all({
    broad: bool("SENTE_DISABLE_CLAUDE_CODE"),
    direct: bool("SENTE_DISABLE_CLAUDE_CODE_SKILLS"),
  }).pipe(Config.map((flags) => flags.broad || flags.direct)),
  enableExa: Config.all({
    experimental,
    enabled: bool("SENTE_ENABLE_EXA"),
    legacy: bool("SENTE_EXPERIMENTAL_EXA"),
  }).pipe(Config.map((flags) => flags.experimental || flags.enabled || flags.legacy)),
  enableParallel: Config.all({
    enabled: bool("SENTE_ENABLE_PARALLEL"),
    legacy: bool("SENTE_EXPERIMENTAL_PARALLEL"),
  }).pipe(Config.map((flags) => flags.enabled || flags.legacy)),
  enableExperimentalModels: bool("SENTE_ENABLE_EXPERIMENTAL_MODELS"),
  enableQuestionTool: bool("SENTE_ENABLE_QUESTION_TOOL"),
  experimentalReferences: enabledByExperimental("SENTE_EXPERIMENTAL_REFERENCES"),
  experimentalBackgroundSubagents: enabledByExperimental("SENTE_EXPERIMENTAL_BACKGROUND_SUBAGENTS"),
  experimentalLspTy: bool("SENTE_EXPERIMENTAL_LSP_TY"),
  experimentalLspTool: enabledByExperimental("SENTE_EXPERIMENTAL_LSP_TOOL"),
  experimentalOxfmt: enabledByExperimental("SENTE_EXPERIMENTAL_OXFMT"),
  experimentalPlanMode: enabledByExperimental("SENTE_EXPERIMENTAL_PLAN_MODE"),
  experimentalCodeMode: enabledByExperimental("SENTE_EXPERIMENTAL_CODE_MODE"),
  experimentalEventSystem: enabledByExperimental("SENTE_EXPERIMENTAL_EVENT_SYSTEM"),
  experimentalWorkspaces: enabledByExperimental("SENTE_EXPERIMENTAL_WORKSPACES"),
  experimentalIconDiscovery: enabledByExperimental("SENTE_EXPERIMENTAL_ICON_DISCOVERY"),
  // Opt-in cross-session project memory. Off by default and deliberately NOT
  // inherited from the blanket SENTE_EXPERIMENTAL switch: memory persists data
  // across sessions, so it requires its own explicit SENTE_EXPERIMENTAL_MEMORY=1.
  // When false, no memory file is read or written and the tool is not offered.
  experimentalMemory: bool("SENTE_EXPERIMENTAL_MEMORY"),
  outputTokenMax: positiveInteger("SENTE_EXPERIMENTAL_OUTPUT_TOKEN_MAX"),
  bashDefaultTimeoutMs: positiveInteger("SENTE_EXPERIMENTAL_BASH_DEFAULT_TIMEOUT_MS"),
  // A shell command still running at its timeout moves to the background instead of being killed.
  shellTimeoutBackground: Config.boolean("SENTE_SHELL_TIMEOUT_BACKGROUND").pipe(Config.withDefault(true)),
  // Lifetime cap for such a background command, and how many may run at once per session.
  shellBackgroundMaxMs: positiveInteger("SENTE_SHELL_BACKGROUND_MAX_MS"),
  shellBackgroundMaxJobs: positiveInteger("SENTE_SHELL_BACKGROUND_MAX_JOBS"),
  experimentalNativeLlm: bool("SENTE_EXPERIMENTAL_NATIVE_LLM"),
  experimentalWebSockets: bool("SENTE_EXPERIMENTAL_WEBSOCKETS"),
  client: Config.string("SENTE_CLIENT").pipe(Config.withDefault("cli")),
}) {}

export type Info = Context.Service.Shape<typeof Service>

const emptyConfigLayer = Service.layer.pipe(
  Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
  Layer.orDie,
)

export const layer = (overrides: Partial<Info> = {}) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const flags = yield* Service
      return Service.of({ ...flags, ...overrides })
    }),
  ).pipe(Layer.provide(emptyConfigLayer))

export const node = LayerNode.make({ service: Service, layer: Service.layer.pipe(Layer.orDie), deps: [] })

export * as RuntimeFlags from "./runtime-flags"
import { LayerNode } from "@sente-ai/core/effect/layer-node"
