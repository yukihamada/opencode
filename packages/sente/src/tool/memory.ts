import { Effect, Schema } from "effect"
import * as Tool from "./tool"
import { Memory } from "../session/memory"
import { Config } from "@/config/config"
import { DataPolicy } from "@/config/data-policy"
import DESCRIPTION from "./memory.txt"
export const Parameters = Schema.Struct({
  text: Schema.String.check(Schema.isMinLength(1)).annotate({
    description: "One durable project fact to remember (a build command, convention, or trap). No secrets.",
  }),
})

type Metadata = {
  saved: boolean
  entries?: number
  reason?: string
}

const failure = {
  disabled: "Project memory is disabled; nothing was written.",
  empty: "Nothing to save (empty after cleanup).",
  blocked: "The note matched a data policy deny pattern; nothing was written.",
  error: "Could not write the local project memory store.",
}

export const MemoryTool = Tool.define<typeof Parameters, Metadata, Memory.Service | Config.Service>(
  "memory",
  Effect.gen(function* () {
    const memory = yield* Memory.Service
    const config = yield* Config.Service

    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context<Metadata>) =>
        Effect.gen(function* () {
          // Honor the active data policy before anything is persisted: mask what
          // the policy masks, and refuse to store input that the policy blocks.
          // The policy runs on the raw input first so a deny rule sees the real
          // secret, not one already redacted by the sanitizer.
          const cfg = yield* config.get()
          const policy = DataPolicy.apply(params.text, cfg.dataPolicy)
          if (policy.blocked) {
            return {
              title: "Memory not saved",
              output: failure.blocked,
              metadata: { saved: false, reason: "blocked" },
            }
          }
          // Preview the sanitized note, never the raw input: the permission UI
          // must not surface a secret the model tried to save.
          const preview = Memory.sanitize(policy.text)
          yield* ctx.ask({
            permission: "memory",
            patterns: ["save"],
            always: ["*"],
            metadata: { note: preview ?? "" },
          })
          const result = yield* memory.save(policy.text)
          if (!result.saved) {
            return {
              title: "Memory not saved",
              output: failure[result.reason ?? "error"],
              metadata: { saved: false, reason: result.reason ?? "unknown" },
            }
          }
          return {
            title: `Remembered (${result.entries} note${result.entries === 1 ? "" : "s"})`,
            output: `Saved to project memory. ${result.entries} note${result.entries === 1 ? "" : "s"} stored for this workspace.`,
            metadata: { saved: true, entries: result.entries },
          }
        }),
    } satisfies Tool.DefWithoutID<typeof Parameters, Metadata>
  }),
)
