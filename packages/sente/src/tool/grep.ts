import path from "path"
import { Effect, Schema } from "effect"
import { Config } from "@/config/config"
import { DataPolicy } from "@/config/data-policy"
import { InstanceState } from "@/effect/instance-state"
import { FSUtil } from "@sente-ai/core/fs-util"
import { Ripgrep } from "@sente-ai/core/ripgrep"
import { assertExternalDirectoryEffect } from "./external-directory"
import DESCRIPTION from "./grep.txt"
import * as Tool from "./tool"

export function formatMatches(
  rows: readonly { path: string; line: number; text: string }[],
  options: { truncated: boolean; hasMore: boolean },
) {
  const output = [`Found ${rows.length} matches${options.hasMore ? " (more matches available)" : ""}`]
  let current = ""
  for (const match of rows) {
    if (current !== match.path) {
      if (current !== "") output.push("")
      current = match.path
      output.push(`${match.path}:`)
    }
    output.push(`  Line ${match.line}: ${match.text}`)
  }
  if (options.truncated) {
    output.push("")
    output.push("(Results truncated. Consider using a more specific path or pattern.)")
  }
  return output.join("\n")
}

/** Said out loud: a silent gap reads as "no such text". Names no file, only how many. */
export const leftOut = (files: number) =>
  `(Matches in ${files} file(s) were left out: a dataPolicy denyPaths pattern keeps their contents from the model.)`

export const Parameters = Schema.Struct({
  pattern: Schema.String.annotate({ description: "The regex pattern to search for in file contents" }),
  path: Schema.optional(Schema.String).annotate({
    description: "The directory or single file to search in. Defaults to the current working directory.",
  }),
  include: Schema.optional(Schema.String).annotate({
    description: 'File pattern to include in the search (e.g. "*.js", "*.{ts,tsx}")',
  }),
})

export const GrepTool = Tool.define(
  "grep",
  Effect.gen(function* () {
    const config = yield* Config.Service
    const fs = yield* FSUtil.Service
    const ripgrep = yield* Ripgrep.Service
    return {
      description: DESCRIPTION,
      parameters: Parameters,
      aliases: { regex: "pattern", regex_pattern: "pattern" },
      execute: (params: { pattern: string; path?: string; include?: string }, ctx: Tool.Context) =>
        Effect.gen(function* () {
          const empty = {
            title: params.pattern,
            metadata: { matches: 0, truncated: false },
            output: "No files found",
          }
          if (!params.pattern) {
            throw new Error("pattern is required")
          }

          yield* ctx.ask({
            permission: "grep",
            patterns: [params.pattern],
            always: ["*"],
            metadata: {
              pattern: params.pattern,
              path: params.path,
              include: params.include,
            },
          })

          const ins = yield* InstanceState.context
          const requested = path.isAbsolute(params.path ?? ins.directory)
            ? (params.path ?? ins.directory)
            : path.join(ins.directory, params.path ?? ".")
          const requestedInfo = yield* fs.stat(requested).pipe(Effect.catch(() => Effect.succeed(undefined)))
          yield* assertExternalDirectoryEffect(ctx, requested, {
            bypass: false,
            kind: requestedInfo?.type === "Directory" ? "directory" : "file",
          })

          const search = FSUtil.resolve(requested)
          const info = yield* fs.stat(search).pipe(Effect.catch(() => Effect.succeed(undefined)))
          // Falling back to the parent directory would return matches from places nobody asked about.
          if (!info) throw new Error(`No such file or directory: ${requested}`)
          const file = info.type === "Directory" ? undefined : search
          const result = yield* ripgrep.grep({
            cwd: file ? path.dirname(file) : search,
            // Without this a path to one file searched every file next to it.
            file: file && path.basename(file),
            pattern: params.pattern,
            include: file ? undefined : params.include,
            limit: 100,
          })
          if (result.length === 0) return empty

          const policy = (yield* config.get()).dataPolicy
          const found = result.map((item) => ({
            path: file ? requested : path.resolve(requested, item.entry.path),
            line: item.line,
            text: item.text,
          }))
          const blocked = new Set(
            [...new Set(found.map((row) => row.path))].filter((item) => DataPolicy.blockedFile(item, ins, policy)),
          )
          const rows = found.filter((row) => !blocked.has(row.path))

          const limit = 100
          const truncated = result.length === limit
          const final = rows
          if (final.length === 0) return { ...empty, output: `${empty.output}\n\n${leftOut(blocked.size)}` }

          const total = rows.length
          const hasMore = truncated || result.length === limit
          const formatted = formatMatches(final, { truncated, hasMore })

          return {
            title: params.pattern,
            metadata: {
              matches: total,
              truncated,
            },
            output: blocked.size ? `${formatted}\n\n${leftOut(blocked.size)}` : formatted,
          }
        }).pipe(Effect.orDie),
    }
  }),
)
