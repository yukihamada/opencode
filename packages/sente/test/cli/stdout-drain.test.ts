import { describe, expect } from "bun:test"
import os from "node:os"
import path from "node:path"
import { Effect } from "effect"
import { cliIt } from "../lib/cli-process"

// Piped stdout/stderr used to be cut at 131072 bytes because process.exit() raced unflushed writes.
// The large inputs must not travel as one argument or environment value: Linux refuses a single string over
// 128 KiB (E2BIG) and Windows limits the whole command line to 32767 characters, so on CI both tests failed
// before the child even started.
const largeConfig = JSON.stringify({
  provider: {
    example: {
      models: Object.fromEntries(
        Array.from({ length: 4000 }, (_, i) => [`model-${i}`, { name: `example-model-${i}-${"x".repeat(40)}` }]),
      ),
    },
  },
})

describe("cli stdout drain", () => {
  cliIt.live("flushes piped stdout larger than the pipe buffer before exiting", ({ sente }) =>
    Effect.gen(function* () {
      const file = path.join(os.tmpdir(), `sente-drain-${process.pid}-${Date.now()}.json`)
      yield* Effect.acquireRelease(
        Effect.promise(() => Bun.write(file, largeConfig)),
        () => Effect.promise(() => Bun.file(file).delete()).pipe(Effect.ignore),
      )
      const result = yield* sente.spawn(["debug", "config"], { env: { SENTE_CONFIG: file } })
      sente.expectExit(result, 0, "debug config")
      expect(Buffer.byteLength(result.stdout)).toBeGreaterThan(131072)
      expect(JSON.parse(result.stdout).provider.example.models["model-3999"].name).toContain("example-model-3999-")
    }),
  )

  cliIt.live("flushes large piped stderr on a non-zero exit path", ({ sente }) =>
    Effect.gen(function* () {
      // JSON writes each control character as a 6-byte \u escape, so a 24000-character argument becomes
      // about 144 KB of stderr.
      const file = "/nonexistent/" + "\u0001".repeat(24000)
      const result = yield* sente.spawn(["run", "--format", "json", "--file", file, "hi"])
      sente.expectExit(result, 1, "run --file")
      expect(Buffer.byteLength(result.stderr)).toBeGreaterThan(131072)
      const lines = result.stderr.split("\n").filter((line) => line.trim().length > 0)
      const record = JSON.parse(lines[lines.length - 1]!)
      expect(record).toMatchObject({ type: "error", level: "fatal", exitCode: 1 })
      expect(record.message).toStartWith("File not found: ")
    }),
  )
})
