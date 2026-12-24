import { expect, test } from "bun:test"
import fs from "fs/promises"
import os from "os"
import path from "path"

// The exerciser is a script, not a bun test, so test/preload.ts does not isolate it. A developer's
// ~/.sente/sente.jsonc and SENTE_CONFIG must not reach the scenarios, or LLM routes fail only locally.
test("httpapi exerciser ignores the developer's home config and SENTE_CONFIG", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "sente-exercise-isolation-"))
  const poisoned = JSON.stringify({ disabled_providers: ["test"] })
  await fs.mkdir(path.join(dir, "home", ".sente"), { recursive: true })
  await fs.writeFile(path.join(dir, "home", ".sente", "sente.jsonc"), poisoned)
  await fs.writeFile(path.join(dir, "explicit.jsonc"), poisoned)

  const proc = Bun.spawn(
    [process.execPath, "run", "script/httpapi-exercise.ts", "--mode", "effect", "--include", "session.prompt"],
    {
      cwd: path.join(import.meta.dir, "..", ".."),
      env: {
        ...process.env,
        SENTE_TEST_HOME: path.join(dir, "home"),
        SENTE_CONFIG: path.join(dir, "explicit.jsonc"),
        NO_COLOR: "1",
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  await fs.rm(dir, { recursive: true, force: true })

  expect(stdout + stderr).toContain("session.prompt")
  expect({ code, output: stdout + stderr }).toEqual({ code: 0, output: expect.not.stringContaining("FAIL") })
}, 120_000)

test("httpapi exerciser auth probes do not write config into the directory it was started from", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "sente-exercise-cwd-"))
  const proc = Bun.spawn(
    [
      process.execPath,
      "run",
      path.join(import.meta.dir, "..", "..", "script", "httpapi-exercise.ts"),
      "--mode",
      "auth",
      "--include",
      "config.update",
    ],
    { cwd: dir, env: { ...process.env, NO_COLOR: "1" }, stdout: "pipe", stderr: "pipe" },
  )
  const [code, output] = await Promise.all([proc.exited, new Response(proc.stdout).text()])
  const left = await fs.readdir(dir)
  await fs.rm(dir, { recursive: true, force: true })

  expect(output).toContain("config.update")
  expect({ code, left }).toEqual({ code: 0, left: [] })
}, 120_000)
