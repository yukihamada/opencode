import { PermissionV1 } from "@sente-ai/core/v1/permission"
import { describe, expect } from "bun:test"
import path from "path"
import { LayerNode } from "@sente-ai/core/effect/layer-node"
import { Cause, Effect, Exit, Layer } from "effect"
import { GlobTool } from "../../src/tool/glob"
import { SessionID, MessageID } from "../../src/session/schema"
import { CrossSpawnSpawner } from "@sente-ai/core/cross-spawn-spawner"
import { Ripgrep } from "@sente-ai/core/ripgrep"
import { FSUtil } from "@sente-ai/core/fs-util"
import { Global } from "@sente-ai/core/global"
import { Truncate } from "@/tool/truncate"
import { Agent } from "../../src/agent/agent"
import { TestInstance, tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { Config } from "@/config/config"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Git } from "@/git"
import { Filesystem } from "@/util/filesystem"
import { Permission } from "../../src/permission"
import type * as Tool from "../../src/tool/tool"

const toolLayer = (flags: Partial<RuntimeFlags.Info> = {}) =>
  LayerNode.compile(
    LayerNode.group([CrossSpawnSpawner.node, FSUtil.node, Ripgrep.node, Truncate.node, Agent.node, Git.node]),
  )

const it = testEffect(toolLayer())
const full = (p: string) => (process.platform === "win32" ? Filesystem.normalizePath(p) : p)

const slash = (p: string) => p.replaceAll("\\", "/")

const ctx = {
  sessionID: SessionID.make("ses_test"),
  messageID: MessageID.make("msg_test"),
  callID: "",
  agent: "build",
  abort: AbortSignal.any([]),
  messages: [],
  metadata: () => Effect.void,
  ask: () => Effect.void,
}

const asks = () => {
  const items: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
  return {
    items,
    next: {
      ...ctx,
      ask: (req: Omit<PermissionV1.Request, "id" | "sessionID" | "tool">) =>
        Effect.sync(() => {
          items.push(req)
        }),
    } satisfies Tool.Context,
  }
}

const githubBase = <A, E, R>(url: string, self: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const previous = process.env.SENTE_REPO_CLONE_GITHUB_BASE_URL
      process.env.SENTE_REPO_CLONE_GITHUB_BASE_URL = url
      return previous
    }),
    () => self,
    (previous) =>
      Effect.sync(() => {
        if (previous) process.env.SENTE_REPO_CLONE_GITHUB_BASE_URL = previous
        else delete process.env.SENTE_REPO_CLONE_GITHUB_BASE_URL
      }),
  )

const git = Effect.fn("GlobToolTest.git")(function* (cwd: string, args: string[]) {
  return yield* Effect.promise(async () => {
    const proc = Bun.spawn(["git", ...args], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    if (code !== 0) throw new Error(stderr.trim() || stdout.trim() || `git ${args.join(" ")} failed`)
    return stdout.trim()
  })
})

describe("tool.glob", () => {
  it.instance("matches files from a directory path", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      yield* Effect.promise(() => Bun.write(path.join(test.directory, "a.ts"), "export const a = 1\n"))
      yield* Effect.promise(() => Bun.write(path.join(test.directory, "b.txt"), "hello\n"))
      const info = yield* GlobTool
      const glob = yield* info.init()
      const result = yield* glob.execute(
        {
          pattern: "*.ts",
          path: test.directory,
        },
        ctx,
      )
      expect(result.metadata.count).toBe(1)
      expect(result.output).toContain(path.join(test.directory, "a.ts"))
      expect(result.output).not.toContain(path.join(test.directory, "b.txt"))
    }),
  )

  it.instance("rejects exact file paths", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const file = path.join(test.directory, "a.ts")
      yield* Effect.promise(() => Bun.write(file, "export const a = 1\n"))
      const info = yield* GlobTool
      const glob = yield* info.init()
      const exit = yield* glob
        .execute(
          {
            pattern: "*.ts",
            path: file,
          },
          ctx,
        )
        .pipe(Effect.exit)
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        const err = Cause.squash(exit.cause)
        expect(err instanceof Error ? err.message : String(err)).toContain("glob path must be a directory")
      }
    }),
  )

  // Regression: "No files found" for .github/workflows/* while grep, over the same tree, found the files.
  it.instance("finds files in hidden directories but never git metadata", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const workflow = path.join(test.directory, ".github", "workflows", "ci.yml")
      const readme = path.join(test.directory, "README.md")
      yield* Effect.promise(() => Bun.write(workflow, "name: ci\n"))
      yield* Effect.promise(() => Bun.write(readme, "hello\n"))
      yield* Effect.promise(() => Bun.write(path.join(test.directory, ".git", "ci.yml"), "name: internal\n"))
      const glob = yield* (yield* GlobTool).init()

      const direct = yield* glob.execute({ pattern: ".github/workflows/*" }, ctx)
      expect(direct.output.split("\n").map(full)).toEqual([full(workflow)])

      // Before, only README.md came back, with nothing to say that .github had been skipped.
      const mixed = yield* glob.execute({ pattern: "{README.md,.github/workflows/*}" }, ctx)
      expect(mixed.output.split("\n").map(full).toSorted()).toEqual([full(workflow), full(readme)].toSorted())

      const anywhere = yield* glob.execute({ pattern: "**/ci.yml" }, ctx)
      expect(anywhere.output.split("\n").map(full)).toEqual([full(workflow)])

      const internal = yield* glob.execute({ pattern: slash(path.join(test.directory, ".git", "*")) }, ctx)
      expect(internal.metadata.count).toBe(0)
    }),
  )

  it.instance("matches absolute patterns", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const top = path.join(test.directory, "docs", "AGENTS.md")
      const nested = path.join(test.directory, "docs", "guide", "AGENTS.md")
      yield* Effect.promise(() => Bun.write(top, "top\n"))
      yield* Effect.promise(() => Bun.write(nested, "nested\n"))
      yield* Effect.promise(() => Bun.write(path.join(test.directory, "AGENTS.md"), "outside docs\n"))
      const glob = yield* (yield* GlobTool).init()
      const run = (...segments: string[]) =>
        glob
          .execute({ pattern: slash(path.join(test.directory, ...segments)) }, ctx)
          .pipe(Effect.map((result) => result.output.split("\n").map(full).toSorted()))

      expect(yield* run("docs", "**", "AGENTS.md")).toEqual([full(top), full(nested)].toSorted())
      // An absolute path names one place, so the same file name further down does not count.
      expect(yield* run("docs", "{AGENTS,CLAUDE}.md")).toEqual([full(top)])
      expect(yield* run("docs", "AGENTS.md")).toEqual([full(top)])
      expect(yield* run("d*", "guide", "*.md")).toEqual([full(nested)])

      const missing = yield* run("missing", "*.md").pipe(Effect.exit)
      expect(Exit.isFailure(missing) && String(Cause.squash(missing.cause))).toContain(
        `No such directory: ${path.join(test.directory, "missing")}`,
      )
    }),
  )

  it.instance("asks before an absolute pattern leaves the project", () =>
    Effect.gen(function* () {
      const outside = yield* tmpdirScoped()
      yield* Effect.promise(() => Bun.write(path.join(outside, "notes", "a.md"), "a\n"))
      const glob = yield* (yield* GlobTool).init()

      const asked = asks()
      const found = yield* glob.execute({ pattern: slash(path.join(outside, "notes", "*.md")) }, asked.next)
      expect(found.metadata.count).toBe(1)
      expect(asked.items.map((item) => item.permission)).toEqual(["glob", "external_directory"])
      expect(asked.items[1].patterns).toEqual([slash(path.join(full(path.join(outside, "notes")), "*"))])

      const denied = yield* glob
        .execute(
          { pattern: slash(path.join(outside, "notes", "*.md")) },
          {
            ...ctx,
            ask: (req) => (req.permission === "external_directory" ? Effect.die(new Error("denied")) : Effect.void),
          },
        )
        .pipe(Effect.exit)
      expect(Exit.isFailure(denied)).toBe(true)
    }),
  )
})
