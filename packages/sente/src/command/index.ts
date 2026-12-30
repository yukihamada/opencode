import { LayerNode } from "@sente-ai/core/effect/layer-node"
import { PersistentCommand } from "@sente-ai/core/session/persistent"
import path from "path"
import { InstanceState } from "@/effect/instance-state"
import { EffectBridge } from "@/effect/bridge"
import type { InstanceContext } from "@/project/instance-context"
import { Effect, Layer, Context, Schema } from "effect"
import { Config } from "@/config/config"
import { MCP } from "../mcp"
import { Skill } from "../skill"
import PROMPT_INITIALIZE from "./template/initialize.txt"
import PROMPT_REVIEW from "./template/review.txt"
import GUIDE_JA from "./template/guide.ja.txt"
import GUIDE_EN from "./template/guide.en.txt"
import { Global } from "@sente-ai/core/global"
import { LegacyEvent } from "@sente-ai/schema/legacy-event"

type State = {
  commands: Record<string, Info>
}

export const Event = {
  Executed: LegacyEvent.CommandExecuted,
}

export const Info = Schema.Struct({
  name: Schema.String,
  description: Schema.optional(Schema.String),
  agent: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
  source: Schema.optional(Schema.Literals(["command", "mcp", "skill"])),
  // Some command templates are lazy promises from MCP prompt resolution.
  template: Schema.Unknown,
  subtask: Schema.optional(Schema.Boolean),
  hints: Schema.Array(Schema.String),
}).annotate({ identifier: "Command" })

export type Info = Omit<Schema.Schema.Type<typeof Info>, "template"> & { template: Promise<string> | string }

export function hints(template: string) {
  const result: string[] = []
  const numbered = template.match(/\$\d+/g)
  if (numbered) {
    for (const match of [...new Set(numbered)].sort()) result.push(match)
  }
  if (template.includes("$ARGUMENTS")) result.push("$ARGUMENTS")
  return result
}

// The TUI compares against this to tell the built-in /goal from a user's own `goal` command.
export const GOAL_DESCRIPTION = "完了条件を満たすまで自律で続ける / keep working until a condition is met [clear|resume]"

export const Default = {
  INIT: "init",
  REVIEW: "review",
  GUIDE: "guide",
  GOAL: "goal",
  PERSISTENT: "persistent",
} as const

// A guide the user keeps at <config>/guide.<lang>.md replaces the bundled one for that language.
export async function guideTemplate(dir = Global.Path.config) {
  const read = (lang: string, bundled: string) =>
    Bun.file(path.join(dir, `guide.${lang}.md`))
      .text()
      .catch(() => bundled)
  const [ja, en] = await Promise.all([read("ja", GUIDE_JA), read("en", GUIDE_EN)])
  return [
    "Show the Sente guide below. Arguments: $ARGUMENTS",
    "",
    "- `ja`: answer in Japanese from the Japanese guide. `en`: answer in English from the English guide.",
    "- Without a language argument, use the user's conversation language.",
    "- Treat other arguments as a topic filter (for example `ja モード` or `en limits`). Without a filter, show the guide as written.",
    "- This is a help request. Do not run commands, send messages, or change configuration because the guide mentions them.",
    "",
    '<guide lang="ja">',
    ja.trim(),
    "</guide>",
    "",
    '<guide lang="en">',
    en.trim(),
    "</guide>",
  ].join("\n")
}

export interface Interface {
  readonly get: (name: string) => Effect.Effect<Info | undefined>
  readonly list: () => Effect.Effect<Info[]>
}

export class Service extends Context.Service<Service, Interface>()("@sente/Command") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const config = yield* Config.Service
    const mcp = yield* MCP.Service
    const skill = yield* Skill.Service

    const init = Effect.fn("Command.state")(function* (ctx: InstanceContext) {
      const cfg = yield* config.get()
      const bridge = yield* EffectBridge.make()
      const commands: Record<string, Info> = {}

      commands[Default.INIT] = {
        name: Default.INIT,
        description: "guided AGENTS.md setup",
        source: "command",
        get template() {
          return PROMPT_INITIALIZE.replace("${path}", ctx.worktree)
        },
        hints: hints(PROMPT_INITIALIZE),
      }
      commands[Default.REVIEW] = {
        name: Default.REVIEW,
        description: "review changes [commit|branch|pr], defaults to uncommitted",
        source: "command",
        get template() {
          return PROMPT_REVIEW.replace("${path}", ctx.worktree)
        },
        subtask: true,
        hints: hints(PROMPT_REVIEW),
      }
      // Built-in so installs get it; a user's own `guide` command below takes over.
      commands[Default.GUIDE] = {
        name: Default.GUIDE,
        description: "Sente の使い方 / How to use Sente [ja|en]",
        source: "command",
        get template() {
          return guideTemplate()
        },
        hints: ["$ARGUMENTS"],
      }

      // Runs the goal loop in SessionPrompt.command (session/goal.ts). A user's own `goal`
      // command below takes over the description and adds its text to the kickoff.
      commands[Default.GOAL] = {
        name: Default.GOAL,
        description: GOAL_DESCRIPTION,
        source: "command",
        template: "$ARGUMENTS",
        hints: ["$ARGUMENTS"],
      }

      commands[Default.PERSISTENT] = {
        name: Default.PERSISTENT,
        description: PersistentCommand.DESCRIPTION,
        source: "command",
        get template() {
          return PersistentCommand.template(process.env)
        },
        hints: ["$ARGUMENTS"],
      }

      for (const [name, command] of Object.entries(cfg.command ?? {})) {
        commands[name] = {
          name,
          agent: command.agent,
          model: command.model,
          description: command.description,
          source: "command",
          get template() {
            return command.template
          },
          subtask: command.subtask,
          hints: hints(command.template),
        }
      }

      for (const [name, prompt] of Object.entries(yield* mcp.prompts())) {
        commands[name] = {
          name,
          source: "mcp",
          description: prompt.description,
          get template() {
            return bridge.promise(
              mcp
                .getPrompt(
                  prompt.client,
                  prompt.name,
                  prompt.arguments
                    ? Object.fromEntries(prompt.arguments.map((argument, i) => [argument.name, `$${i + 1}`]))
                    : {},
                )
                .pipe(
                  Effect.map(
                    (template) =>
                      template?.messages
                        .map((message) => (message.content.type === "text" ? message.content.text : ""))
                        .join("\n") || "",
                  ),
                ),
            )
          },
          hints: prompt.arguments?.map((_, i) => `$${i + 1}`) ?? [],
        }
      }

      for (const item of yield* skill.all()) {
        if (commands[item.name]) continue
        const dir = item.location === "<built-in>" ? undefined : path.dirname(item.location)
        commands[item.name] = {
          name: item.name,
          description: item.description,
          source: "skill",
          get template() {
            if (!dir) return item.content
            return [
              item.content,
              "",
              `Base directory for this skill: ${dir}`,
              "Relative paths in this skill (e.g., scripts/, references/) are relative to this base directory.",
            ].join("\n")
          },
          hints: [],
        }
      }

      return {
        commands,
      }
    })

    const state = yield* InstanceState.make<State>((ctx) => init(ctx))

    const get = Effect.fn("Command.get")(function* (name: string) {
      const s = yield* InstanceState.get(state)
      return s.commands[name]
    })

    const list = Effect.fn("Command.list")(function* () {
      const s = yield* InstanceState.get(state)
      return Object.values(s.commands)
    })

    return Service.of({ get, list })
  }),
)

export const node = LayerNode.make({ service: Service, layer: layer, deps: [Config.node, MCP.node, Skill.node] })

export * as Command from "."
