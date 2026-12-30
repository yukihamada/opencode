import { expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import { HomeFooter } from "../../../src/feature-plugins/home/footer"
import { createTuiPluginApi } from "../../fixture/tui-plugin"

const version = "0.0.0-persistent-pty-20261229"
const directory = "/workspace/" + "広い作業フォルダ/".repeat(8) + "sente"

test("a long directory and build label keep one footer row through a resize", async () => {
  const theme = createTuiPluginApi().theme.current
  const app = await testRender(
    () => (
      <box height="100%">
        <box flexGrow={1} minHeight={0}>
          <text>∞ Persistent Ready</text>
        </box>
        <HomeFooter theme={theme} directory={directory} branch="main" version={version} />
      </box>
    ),
    { width: 40, height: 8 },
  )
  try {
    for (const width of [40, 80, 120, 40]) {
      app.resize(width, 8)
      await app.renderOnce()
      const lines = app
        .captureCharFrame()
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
      expect(lines).toHaveLength(2)
      expect(lines[0]).toBe("∞ Persistent Ready")
      expect(lines[1]).toContain("sente:main")
      if (width === 40) expect(lines[1]).not.toContain("Sente v")
      else expect(lines[1]).toEndWith(`◆ Sente v${version}`)
    }
  } finally {
    app.renderer.destroy()
  }
})

test("the MCP count and status action stay readable on a narrow terminal", async () => {
  const theme = createTuiPluginApi().theme.current
  const app = await testRender(
    () => (
      <HomeFooter
        theme={theme}
        directory="~/開発/sente"
        branch="main"
        version={version}
        mcp={{ count: 2, failed: true }}
      />
    ),
    { width: 40, height: 6 },
  )
  try {
    await app.renderOnce()
    const lines = app
      .captureCharFrame()
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain("~/開発/sente:main")
    expect(lines[0]).toEndWith("⊙ 2 MCP /status")
  } finally {
    app.renderer.destroy()
  }
})

test.each(["frontend", "backend"])("a long shared branch still identifies %s alongside MCP status", async (project) => {
  const theme = createTuiPluginApi().theme.current
  const branch = "feature/persistent-mode"
  const app = await testRender(
    () => (
      <box height="100%">
        <box flexGrow={1} minHeight={0}>
          <text>∞ Persistent Ready</text>
        </box>
        <HomeFooter
          theme={theme}
          directory={`~/${project}`}
          branch={branch}
          version={version}
          mcp={{ count: 2, failed: false }}
        />
      </box>
    ),
    { width: 40, height: 6 },
  )
  try {
    for (const width of [40, 80, 40]) {
      app.resize(width, 6)
      await app.renderOnce()
      const lines = app
        .captureCharFrame()
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
      expect(lines).toHaveLength(2)
      expect(lines[0]).toBe("∞ Persistent Ready")
      expect(lines[1]).toContain(`~/${project}`)
      expect(lines[1]).toContain("⊙ 2 MCP /status")
      if (width === 40) expect(lines[1]).not.toContain("persistent-mode")
      else expect(lines[1]).toContain(branch)
    }
  } finally {
    app.renderer.destroy()
  }
})

test.each(["東京", "京都"])("a wide %s project with a shared suffix keeps both ends", async (city) => {
  const theme = createTuiPluginApi().theme.current
  const app = await testRender(
    () => (
      <HomeFooter
        theme={theme}
        directory={`C:\\projects\\${city}の長い作業フォルダ共通末尾\\`}
        branch="作業用ブランチ"
        version={version}
        mcp={{ count: 2, failed: false }}
      />
    ),
    { width: 40, height: 6 },
  )
  try {
    await app.renderOnce()
    const row = app.captureCharFrame().trim()
    expect(row).toStartWith(city)
    expect(row).toContain("…")
    expect(row).toContain("共通末尾")
    expect(row).toEndWith("⊙ 2 MCP /status")
    expect(row).not.toContain("\n")
    expect(row).not.toContain("�")
  } finally {
    app.renderer.destroy()
  }
})
