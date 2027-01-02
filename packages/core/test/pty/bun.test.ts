import { expect, test } from "bun:test"

test.skipIf(process.platform === "win32")("Bun PTY delivers a short command's output before its exit", async () => {
  const { spawn } = await import("../../src/pty/pty.bun")
  const events: (string | number)[] = []
  const ended = Promise.withResolvers<void>()
  const proc = spawn("/usr/bin/env", ["sh", "-c", "printf 'ready✓'; exit 7"], { name: "xterm-256color" })
  const data = proc.onData((chunk) => events.push(chunk))
  const end = proc.onExit(({ exitCode }) => {
    events.push(exitCode)
    ended.resolve()
  })

  try {
    await ended.promise
    expect(events.at(-1)).toBe(7)
    expect(events.slice(0, -1).join("")).toBe("ready✓")
  } finally {
    data.dispose()
    end.dispose()
  }
})
