import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import path from "node:path"

test("developer setup stops before install on a Bun version mismatch", async () => {
  const root = await mkdtemp(path.join(import.meta.dir, ".developer-setup-"))
  try {
    const script = path.join(root, "script/setup.ts")
    await Bun.write(script, Bun.file(path.resolve(import.meta.dir, "../../../script/setup.ts")))
    const manifest = path.join(root, "package.json")
    const setup = (version: string) =>
      Bun.write(manifest, JSON.stringify({ name: "setup-test", packageManager: `bun@${version}` }))
    const run = () => Bun.spawnSync([process.execPath, script], { cwd: root })
    const other = Bun.version === "1.4.0" ? "1.4.4" : "1.4.0"

    await setup(other)
    const mismatch = run()
    expect(mismatch.exitCode).toBe(1)
    expect(mismatch.stderr.toString()).toContain(`pins Bun ${other} in package.json; you are using Bun ${Bun.version}`)
    expect(mismatch.stderr.toString()).toContain("bun run setup")
    expect(mismatch.stderr.toString()).toContain(`bun-v${other}`)
    expect(mismatch.stderr.toString()).toContain("run `bun install` directly")
    expect(mismatch.stdout.toString()).not.toContain("bun install")

    await setup(Bun.version)
    const match = run()
    expect(match.exitCode, match.stderr.toString()).toBe(0)
    expect(match.stdout.toString()).toContain("bun install")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
