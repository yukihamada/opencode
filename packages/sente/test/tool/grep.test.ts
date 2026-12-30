import { PermissionV1 } from "@sente-ai/core/v1/permission"
import { describe, expect } from "bun:test"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { LayerNode } from "@sente-ai/core/effect/layer-node"
import { Cause, Effect, Exit, Layer } from "effect"
import { GrepTool } from "../../src/tool/grep"
import { provideInstance, testInstanceStoreLayer, TestInstance, tmpdirScoped } from "../fixture/fixture"
import { SessionID, MessageID } from "../../src/session/schema"
import { CrossSpawnSpawner } from "@sente-ai/core/cross-spawn-spawner"
import { Global } from "@sente-ai/core/global"
import { Truncate } from "@/tool/truncate"
import { Agent } from "../../src/agent/agent"
import { Ripgrep } from "@sente-ai/core/ripgrep"
import { FSUtil } from "@sente-ai/core/fs-util"
import { testEffect } from "../lib/effect"
import { Permission } from "../../src/permission"
import type * as Tool from "../../src/tool/tool"
import { Config } from "@/config/config"
import { TestConfig } from "../fixture/config"
import type { ConfigV1 } from "@sente-ai/core/v1/config/config"
import { Git } from "@/git"
import { Filesystem } from "@/util/filesystem"

const toolLayer = (cfg: ConfigV1.Info = {}) =>
  LayerNode.compile(
    LayerNode.group([
      CrossSpawnSpawner.node,
      FSUtil.node,
      Ripgrep.node,
      Truncate.node,
      Agent.node,
      Git.node,
      Config.node,
    ]),
    [[Config.node, TestConfig.layer({ get: () => Effect.succeed(cfg) })]],
  )

const it = testEffect(toolLayer())
const denying = testEffect(toolLayer({ dataPolicy: { mode: "block", denyPaths: ["**/*.env"] } }))
const rooted = testEffect(Layer.mergeAll(toolLayer(), testInstanceStoreLayer))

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

const root = path.join(__dirname, "../..")
const full = (p: string) => (process.platform === "win32" ? Filesystem.normalizePath(p) : p)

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

const git = Effect.fn("GrepToolTest.git")(function* (cwd: string, args: string[]) {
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

describe("tool.grep", () => {
  rooted.live("basic search", () =>
    Effect.gen(function* () {
      const info = yield* GrepTool
      const grep = yield* info.init()
      const result = yield* provideInstance(root)(
        grep.execute(
          {
            pattern: "export",
            path: path.join(root, "src/tool"),
            include: "*.ts",
          },
          ctx,
        ),
      )
      expect(result.metadata.matches).toBeGreaterThan(0)
      expect(result.output).toContain("Found")
    }),
  )

  // openai/gpt-6.2-sol sent `regex` instead of `pattern` in 49 of 4493 calls over 14 days.
  it.instance("accepts the pattern under the name regex, and prefers pattern when both are sent", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      yield* Effect.promise(() => Bun.write(path.join(test.directory, "a.txt"), "hello\nworld"))
      const grep = yield* (yield* GrepTool).init()
      const renamed = yield* grep.execute({ regex: "hel+o", path: test.directory } as never, ctx)
      expect(renamed.metadata.matches).toBe(1)
      expect(renamed.title).toBe("hel+o")
      const both = yield* grep.execute({ regex: "hel+o", pattern: "absent", path: test.directory } as never, ctx)
      expect(both.metadata.matches).toBe(0)
    }),
  )

  it.instance("no matches returns correct output", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      yield* Effect.promise(() => Bun.write(path.join(test.directory, "test.txt"), "hello world"))
      const info = yield* GrepTool
      const grep = yield* info.init()
      const result = yield* grep.execute(
        {
          pattern: "xyznonexistentpatternxyz123",
          path: test.directory,
        },
        ctx,
      )
      expect(result.metadata.matches).toBe(0)
      expect(result.output).toBe("No files found")
    }),
  )

  it.instance("finds matches in tmp instance", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      yield* Effect.promise(() => Bun.write(path.join(test.directory, "test.txt"), "line1\nline2\nline3"))
      const info = yield* GrepTool
      const grep = yield* info.init()
      const result = yield* grep.execute(
        {
          pattern: "line",
          path: test.directory,
        },
        ctx,
      )
      expect(result.metadata.matches).toBeGreaterThan(0)
    }),
  )

  it.instance("does not report an unknown total when results are truncated", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      yield* Effect.promise(() =>
        Promise.all(
          Array.from({ length: 101 }, (_, index) =>
            Bun.write(path.join(test.directory, `match-${index}.txt`), "needle"),
          ),
        ),
      )
      const info = yield* GrepTool
      const grep = yield* info.init()
      const result = yield* grep.execute({ pattern: "needle", path: test.directory, include: "*.txt" }, ctx)

      expect(result.output).toContain("(Results truncated. Consider using a more specific path or pattern.)")
      expect(result.output).not.toMatch(/showing \d+ of \d+ matches/)
    }),
  )

  it.instance("supports exact file paths", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const file = path.join(test.directory, "test.txt")
      yield* Effect.promise(() => Bun.write(file, "line1\nline2\nline3"))
      const info = yield* GrepTool
      const grep = yield* info.init()
      const result = yield* grep.execute(
        {
          pattern: "line2",
          path: file,
        },
        ctx,
      )
      expect(result.metadata.matches).toBe(1)
      expect(result.output).toContain(file)
      expect(result.output).toContain("Line 2: line2")
    }),
  )

  // On 2026-12-18〜19, 12 of 23 greps on one file came back with matches from its neighbours.
  it.instance("searches only the given file when path is a file", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const file = path.join(test.directory, "target.txt")
      yield* Effect.promise(() =>
        Promise.all([
          Bun.write(file, "needle in target"),
          Bun.write(path.join(test.directory, "neighbour.txt"), "needle in neighbour"),
          Bun.write(path.join(test.directory, "nested", "deep.txt"), "needle in nested"),
        ]),
      )
      const info = yield* GrepTool
      const grep = yield* info.init()
      // A file named outright is searched even when the model also passes a filter that does not fit it.
      for (const include of [undefined, "*.md"]) {
        const result = yield* grep.execute({ pattern: "needle", path: file, include }, ctx)
        expect(result.metadata.matches).toBe(1)
        expect(result.output).toContain("needle in target")
        expect(result.output).not.toContain("neighbour")
        expect(result.output).not.toContain("nested")
      }
    }),
  )

  it.instance("a path that does not exist is an error, not a search of its parent", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      yield* Effect.promise(() => Bun.write(path.join(test.directory, "neighbour.txt"), "needle"))
      const info = yield* GrepTool
      const grep = yield* info.init()
      const missing = path.join(test.directory, "missing.txt")
      const exit = yield* grep.execute({ pattern: "needle", path: missing }, ctx).pipe(Effect.exit)
      expect(Exit.isFailure(exit) && Cause.pretty(exit.cause)).toContain(`No such file or directory: ${missing}`)
    }),
  )

  it.instance("does not ask for external_directory when alias path is allowed", () =>
    Effect.gen(function* () {
      if (process.platform === "win32") return

      yield* TestInstance
      const tmp = yield* Effect.acquireRelease(
        Effect.promise(() => fs.mkdtemp(path.join(os.tmpdir(), "sente-grep-alias-"))),
        (dir) => Effect.promise(() => fs.rm(dir, { recursive: true, force: true })),
      )
      const real = path.join(tmp, "real")
      const alias = path.join(tmp, "alias")
      yield* Effect.promise(() => fs.mkdir(real))
      yield* Effect.promise(() => fs.symlink(real, alias, "dir"))
      yield* Effect.promise(() => Bun.write(path.join(real, "test.txt"), "needle"))

      const ruleset = Permission.fromConfig({
        grep: "allow",
        external_directory: {
          [path.join(alias, "*")]: "allow",
        },
      })
      const requests: Array<Omit<PermissionV1.Request, "id" | "sessionID" | "tool">> = []
      const next: Tool.Context = {
        ...ctx,
        ask: (req) =>
          Effect.sync(() => {
            const needsAsk = req.patterns.some(
              (pattern) => Permission.evaluate(req.permission, pattern, ruleset).action !== "allow",
            )
            if (needsAsk) requests.push(req)
          }),
      }

      const info = yield* GrepTool
      const grep = yield* info.init()
      const result = yield* grep.execute(
        {
          pattern: "needle",
          path: alias,
          include: "*.txt",
        },
        next,
      )

      expect(result.metadata.matches).toBe(1)
      expect(result.output).toContain(path.join(alias, "test.txt"))
      expect(result.output).not.toContain(path.join(real, "test.txt"))
      expect(requests.find((req) => req.permission === "external_directory")).toBeUndefined()
    }),
  )

  // rg is only downloaded into Global.Path.bin when the Grep tool first runs, so telling the model
  // to count matches with `rg` in Bash fails with "command not found" on a fresh environment
  // (backlog 20261208). The tool's own output already reports the count, so the description must
  // point there instead of unconditionally routing counting through Bash + rg.
  it.instance("description points counting at this tool's own match count", () =>
    Effect.gen(function* () {
      const info = yield* GrepTool
      const grep = yield* info.init()
      expect(grep.description).toContain("Found N matches")
      expect(grep.description).toContain("not always installed")
      // The count is capped at the tool's 100-row limit, so the description must say so.
      expect(grep.description).toContain("stops at 100")
    }),
  )

  denying.instance("leaves out files under dataPolicy.denyPaths and says so", () =>
    Effect.gen(function* () {
      const dir = (yield* TestInstance).directory
      yield* Effect.promise(() =>
        Promise.all([
          Bun.write(path.join(dir, "app.env"), "needle=hidden-value"),
          Bun.write(path.join(dir, "app.ts"), "needle visible"),
        ]),
      )
      const grep = yield* (yield* GrepTool).init()

      const all = yield* grep.execute({ pattern: "needle", path: dir }, ctx)
      expect(all.metadata.matches).toBe(1)
      expect(all.output).toContain("needle visible")
      expect(all.output).not.toContain("hidden-value")
      expect(all.output).toContain("Matches in 1 file(s) were left out")

      const one = yield* grep.execute({ pattern: "needle", path: path.join(dir, "app.env") }, ctx)
      expect(one.output).not.toContain("hidden-value")
      expect(one.output).toContain("denyPaths")
    }),
  )
})
