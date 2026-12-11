import path from "node:path"

const root = path.resolve(import.meta.dir, "..")
const { packageManager } = (await Bun.file(path.join(root, "package.json")).json()) as { packageManager: string }
const expected = packageManager.slice("bun@".length)

if (Bun.version !== expected) {
  console.error(
    `This repository pins Bun ${expected} in package.json; you are using Bun ${Bun.version}. ` +
      "Dependency patches may not apply with a different Bun version. " +
      `Switch to Bun ${expected} (curl -fsSL https://bun.sh/install | bash -s "bun-v${expected}") and rerun \`bun run setup\`, ` +
      "or run `bun install` directly to continue with your current version.",
  )
  process.exit(1)
}

const install = Bun.spawn([process.execPath, "install"], {
  cwd: root,
  stdin: "inherit",
  stdout: "inherit",
  stderr: "inherit",
})
process.exit((await install.exited) || (install.signalCode ? 1 : 0))
