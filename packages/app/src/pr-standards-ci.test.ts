import { expect, test } from "bun:test"

test("the disabled PR standards workflow is not discoverable by GitHub Actions", async () => {
  const workflows = new URL("../../../.github/workflows/", import.meta.url)
  for (const extension of ["yml", "yaml"]) {
    expect(await Bun.file(new URL(`pr-standards.${extension}`, workflows)).exists()).toBe(false)
  }
})
