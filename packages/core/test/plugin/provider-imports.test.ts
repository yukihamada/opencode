import { expect, test } from "bun:test"
import path from "path"

const root = path.join(import.meta.dir, "../..")
const providers = Array.from(new Bun.Glob("src/plugin/provider/*.ts").scanSync({ cwd: root })).sort()

// The full suite shares one module graph, so a provider module that only loads as a
// second import hides an initialization cycle. Each entry gets its own process here.
test("each provider plugin module loads as the first import", async () => {
  // A few at a time: 30 processes at once can starve the timing-based tests that turbo runs alongside.
  const results: { file: string; code: number; error?: string }[] = []
  for (let index = 0; index < providers.length; index += 4) {
    results.push(...(await Promise.all(providers.slice(index, index + 4).map(load))))
  }
  expect(providers.length).toBeGreaterThan(0)
  expect(results.filter((result) => result.code !== 0)).toEqual([])
}, 60_000)

async function load(file: string) {
  const proc = Bun.spawn([process.execPath, "-e", `await import(${JSON.stringify("./" + file)})`], {
    cwd: root,
    stdout: "ignore",
    stderr: "pipe",
  })
  const stderr = await new Response(proc.stderr).text()
  return { file, code: await proc.exited, error: stderr.split("\n").find((line) => line.includes("Error")) }
}
