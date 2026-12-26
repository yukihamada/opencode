import { expect, test } from "bun:test"
import { fileURLToPath } from "node:url"

test("the Linux E2E runner resolves a Playwright Chromium download", async () => {
  const workflow = Bun.YAML.parse(await Bun.file(new URL("../../../.github/workflows/test.yml", import.meta.url)).text()) as {
    jobs: { e2e: { strategy: { matrix: { settings: { name: string; host: string }[] } } } }
  }
  const host = workflow.jobs.e2e.strategy.matrix.settings.find((setting) => setting.name === "linux")?.host
  const version = host?.match(/^ubuntu-(\d{2}\.\d{2})$/)?.[1]
  if (!version) throw new Error(`Expected a pinned Ubuntu release for Linux E2E, got ${host}`)

  const result = Bun.spawnSync([process.execPath, "x", "--no-install", "playwright", "install", "--dry-run", "chromium"], {
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    env: { ...process.env, PLAYWRIGHT_HOST_PLATFORM_OVERRIDE: `ubuntu${version}-x64` },
  })
  expect(result.exitCode).toBe(0)
  // Playwright's dry run still exits successfully when a platform has no download URL.
  expect(result.stdout.toString()).toMatch(/^  Download url: +https:\/\/\S+\/chrome-linux64\.zip$/m)
})
