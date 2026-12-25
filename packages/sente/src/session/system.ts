import { LayerNode } from "@sente-ai/core/effect/layer-node"
import { Context, Effect, Layer } from "effect"

import { InstanceState } from "@/effect/instance-state"

import PROMPT_ANTHROPIC from "./prompt/anthropic.txt"
import PROMPT_DEFAULT from "./prompt/default.txt"
import PROMPT_BEAST from "./prompt/beast.txt"
import PROMPT_GEMINI from "./prompt/gemini.txt"
import PROMPT_GPT from "./prompt/gpt.txt"
import PROMPT_ASTRA from "./prompt/gpt-astra.txt"
import PROMPT_KIMI from "./prompt/kimi.txt"
import PROMPT_META from "./prompt/meta.txt"

import PROMPT_CODEX from "./prompt/codex.txt"
import PROMPT_TRINITY from "./prompt/trinity.txt"
import type { Provider } from "@/provider/provider"
import type { Agent } from "@/agent/agent"
import { Permission } from "@/permission"
import { Skill } from "@/skill"
import { AbsolutePath } from "@sente-ai/core/schema"
import { Location } from "@sente-ai/core/location"
import { LocationServiceMap, locationServiceMapLayer } from "@sente-ai/core/location-services"
import { Reference } from "@sente-ai/core/reference"
import { MCP } from "@/mcp"
import { PermissionV1 } from "@sente-ai/core/v1/permission"
import { Config } from "@/config/config"
import { PluginV2 } from "@sente-ai/core/plugin"

// The 2026-12-12 daily run still spent 3 of 30 model steps on a todowrite call with nothing else:
// the first step (registering the list "before" any work), a status flip before the commit, and the
// final completion. Each one re-reads ~90k cached tokens for no progress, so the rules ask for
// todowrite to ride along with a real tool call.
export const WORK_TRACKING = [
  `Work tracking rules:`,
  `- When the user gives you a task, request, or instruction, register it with the todowrite tool in the same response as your first tool call for that work (status in_progress, then completed when done).`,
  `- Break multi-step work into individual todo items so each unit of work is visible.`,
  `- When you delegate work to a subagent via the task tool, make sure the delegated work is also captured as a todo item, and mark it completed only after the subagent's result is verified.`,
  `- Keep the todo list current, but never spend a response on todowrite alone: send each status change together with the next real tool call, and mark the last item completed together with the final check, so the response after it can be your answer.`,
].join("\n")

// Lives beside WORK_TRACKING so every model gets it: the 20261209 rule sat only in default.txt, and the
// configured default (teai/openai/gpt-6.2-sol) uses gpt-astra.txt. On 20261218 that model wrote a
// happy-path test for /wait, saw it fail with "Model unavailable: test/test-model", replaced it with
// an error-path test, and the final report never mentioned the failure (sente.jsonl lines 60-85).
export const REPORTING = [
  `Reporting rules:`,
  `- Report only checks you actually ran in this session. If you say you will run a check (a test, a typecheck, confirming that a new test fails without your change), run it before you report its result. If you skip it, say it was not run. "It would fail on the old code" is a prediction, not a verified result.`,
  `- If a test or check you wrote fails and you drop, rewrite, or weaken it instead of making it pass, say so in your final answer with the failure you saw and why you changed course.`,
  `- Before reporting that a tool operation was blocked or could not be completed, check the tool results for that same operation and target. If a later attempt completed the same operation, report the successful outcome and mention the earlier failure only if it still matters.`,
].join("\n")

// Every provider prompt used to open with "You are OpenCode". On 20261225 the user's rules allowed
// commits in Sente but limited "the OpenCode V2 harness" to read-only git, so the model (and the model
// that took over) applied the wrong section and left a finished fix uncommitted. This also covers
// agents with a custom prompt, which never see the provider prompt.
export const IDENTITY = [
  `You are running in Sente, the coding agent started with the \`sente\` command.`,
  `Sente is a fork of OpenCode, so its source code, file names, and docs may still say "opencode", but it is a separate harness. When instructions apply to a named harness, follow the ones for Sente and the ones for all harnesses; sections scoped to another harness (OpenCode, OpenCode V2, Claude Code, Codex) are not about this session. Tool permission results always apply.`,
].join("\n")

export function provider(model: Provider.Model) {
  if (model.api.id.includes("muse")) {
    const name = model.api.id.includes("muse-glimmer") ? "Muse Glimmer" : "Muse Spark"
    return [PROMPT_META.replaceAll("{{MODEL_NAME}}", name)]
  }
  if (model.api.id.includes("gpt-4") || model.api.id.includes("o1") || model.api.id.includes("o3"))
    return [PROMPT_BEAST]
  if (model.api.id.includes("gpt")) {
    if (model.api.id.includes("gpt-6")) return [PROMPT_ASTRA]
    if (model.api.id.includes("codex")) {
      return [PROMPT_CODEX]
    }
    return [PROMPT_GPT]
  }
  if (model.api.id.includes("gemini-")) return [PROMPT_GEMINI]
  if (model.api.id.includes("claude")) return [PROMPT_ANTHROPIC]
  if (model.api.id.toLowerCase().includes("trinity")) return [PROMPT_TRINITY]
  if (
    model.api.id.toLowerCase().includes("kimi") ||
    ["kimi-for-coding", "moonshotai", "moonshotai-cn"].includes(model.providerID)
  )
    return [PROMPT_KIMI]
  return [PROMPT_DEFAULT]
}

export interface Interface {
  readonly environment: (model: Provider.Model) => Effect.Effect<string[]>
  readonly skills: (agent: Agent.Info) => Effect.Effect<string | undefined>
  readonly mcp: (agent: Agent.Info, permission?: PermissionV1.Ruleset) => Effect.Effect<string | undefined>
}

export class Service extends Context.Service<Service, Interface>()("@sente/SystemPrompt") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const skill = yield* Skill.Service
    const mcp = yield* MCP.Service
    const locations = yield* LocationServiceMap.Service
    const config = yield* Config.Service

    return Service.of({
      environment: Effect.fn("SystemPrompt.environment")(function* (model: Provider.Model) {
        const ctx = yield* InstanceState.context
        const cfg = yield* config.get()
        // References only exist when the config declares them (same rule as Agent.state).
        // Asking the location services for an always-empty list boots that whole service
        // graph — including a catalog entry for every model models.dev knows — on every
        // prompt: about 100MB and 0.2s before the first model call.
        const references =
          Object.keys(cfg.references ?? cfg.reference ?? {}).length > 0
            ? yield* Effect.gen(function* () {
                // The plugin that registers config references loads in the background; without
                // waiting, the first prompt of a run was built before any reference existed.
                yield* (yield* PluginV2.Service).wait(PluginV2.ID.make("core/config-reference"))
                return (yield* (yield* Reference.Service).list()).filter(
                  (reference) => reference.description !== undefined,
                )
              }).pipe(
                Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(ctx.directory) }))),
              )
            : []
        return [
          IDENTITY,
          [
            `You are powered by the model named ${model.api.id}. The exact model ID is ${model.providerID}/${model.api.id}`,
            `Here is some useful information about the environment you are running in:`,
            `<env>`,
            `  Working directory: ${ctx.directory}`,
            `  Workspace root folder: ${ctx.worktree}`,
            `  Is directory a git repo: ${ctx.project.vcs === "git" ? "yes" : "no"}`,
            `  Platform: ${process.platform}`,
            `  Today's date: ${new Date().toDateString()}`,
            `</env>`,
          ].join("\n"),
          WORK_TRACKING,
          REPORTING,
          references.length === 0
            ? undefined
            : [
                "Project references provide additional directories that can be accessed when relevant.",
                "<available_references>",
                ...references
                  .toSorted((a, b) => a.name.localeCompare(b.name))
                  .flatMap((reference) => [
                    "  <reference>",
                    `    <name>${reference.name}</name>`,
                    `    <path>${reference.path}</path>`,
                    ...(reference.description === undefined
                      ? []
                      : [`    <description>${reference.description}</description>`]),
                    "  </reference>",
                  ]),
                "</available_references>",
              ].join("\n"),
        ].filter((part): part is string => part !== undefined)
      }),

      skills: Effect.fn("SystemPrompt.skills")(function* (agent: Agent.Info) {
        if (Permission.disabled(["skill"], agent.permission).has("skill")) return

        const list = yield* skill.available(agent)

        return [
          "Skills provide specialized instructions and workflows for specific tasks.",
          "Use the skill tool to load a skill when a task matches its description.",
          // the agents seem to ingest the information about skills a bit better if we present a more verbose
          // version of them here and a less verbose version in tool description, rather than vice versa.
          Skill.fmt(list, { verbose: true }),
        ].join("\n")
      }),

      mcp: Effect.fn("SystemPrompt.mcp")(function* (agent: Agent.Info, permission?: PermissionV1.Ruleset) {
        const ruleset = Permission.merge(agent.permission, permission ?? [])
        const instructions = (yield* mcp.instructions()).filter(
          (item) => item.tools.length === 0 || Permission.disabled(item.tools, ruleset).size < item.tools.length,
        )
        if (instructions.length === 0) return

        return [
          "<mcp_instructions>",
          ...instructions.flatMap((item) => [
            `  <server name="${item.name}">`,
            ...item.instructions.split("\n").map((line) => `    ${line}`),
            "  </server>",
          ]),
          "</mcp_instructions>",
        ].join("\n")
      }),
    })
  }),
)

const locationServiceMapNode = LayerNode.make({
  service: LocationServiceMap.Service,
  layer: locationServiceMapLayer,
  deps: [],
})

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [Config.node, Skill.node, MCP.node, locationServiceMapNode],
})

export * as SystemPrompt from "./system"
