import type { TuiPlugin, TuiPluginApi } from "@sente-ai/plugin/tui"
import type { BuiltinTuiPlugin } from "../builtins"
import { createMemo, Show } from "solid-js"
import { useTerminalDimensions } from "@opentui/solid"
import { abbreviateHome } from "../../runtime"
import { useTuiPaths } from "../../context/runtime"
import { useHomeSessionDestination } from "../../routes/home/session-destination"
import { versionLabel } from "../../util/version"
import { displaySlice, promptOffsetWidth } from "../../prompt/display"

const id = "internal:home-footer"

function View(props: { api: TuiPluginApi }) {
  const destination = useHomeSessionDestination()
  const paths = useTuiPaths()
  const dir = createMemo(() => {
    const selected = destination?.destination()
    if (!selected || selected.type === "new") return undefined
    const out = abbreviateHome(selected.directory, paths.home)
    const branch =
      selected.directory === (props.api.state.path.directory || paths.cwd) ? props.api.state.vcs?.branch : undefined
    return { directory: out, branch }
  })
  const mcp = createMemo(() => {
    const list = props.api.state.mcp()
    if (!list.length) return undefined
    return {
      count: list.filter((item) => item.status === "connected").length,
      failed: list.some((item) => item.status === "failed"),
    }
  })

  return (
    <HomeFooter
      directory={dir()?.directory}
      branch={dir()?.branch}
      version={props.api.app.version}
      theme={props.api.theme.current}
      mcp={mcp()}
    />
  )
}

// Keep the end of a path without starting in the middle of a wide character.
function tail(value: string, room: number) {
  const width = promptOffsetWidth(value)
  const start = Math.max(0, width - room)
  const out = displaySlice(value, start, width)
  return promptOffsetWidth(out) <= room ? out : displaySlice(value, start + 1, width)
}

function projectLabel(directory: string, name: string, branch: string, available: number) {
  if (available < 2) return ""
  const size = promptOffsetWidth(name)
  if (size > available) {
    // Preserve both ends of a long project name when projects share a suffix.
    const head = displaySlice(name, 0, Math.floor((available - 1) / 2))
    return head + "…" + tail(name, available - promptOffsetWidth(head) - 1)
  }
  const suffix = branch && size + 1 + promptOffsetWidth(branch) <= available ? ":" + branch : ""
  const room = available - promptOffsetWidth(suffix)
  if (promptOffsetWidth(directory) <= room) return directory + suffix
  if (size + 2 > room) return name + suffix
  return "…" + tail(directory, room - 1) + suffix
}

export function HomeFooter(props: {
  directory?: string
  branch?: string
  version: string
  theme: TuiPluginApi["theme"]["current"]
  mcp?: { count: number; failed: boolean }
}) {
  const dimensions = useTerminalDimensions()
  const version = createMemo(() => `Sente ${versionLabel(props.version)}`)
  const layout = createMemo(() => {
    const directory = props.directory?.replace(/[\r\n\t]/g, " ") ?? ""
    const branch = props.branch?.replace(/[\r\n\t]/g, " ") ?? ""
    const mcp = props.mcp ? Bun.stringWidth(`⊙ ${props.mcp.count} MCP /status`) + 2 : 0
    const available = dimensions().width - 4 - mcp
    const label = Bun.stringWidth(`◆ ${version()}`) + 2
    // Drop the build label before sacrificing a project name or its branch.
    const name = directory.split(/[\\/]/).filter(Boolean).at(-1) || directory
    const minimum = promptOffsetWidth(name) + (branch ? promptOffsetWidth(branch) + 1 : 0)
    const showVersion = Math.max(minimum, Math.min(18, promptOffsetWidth(directory))) + label <= available
    const room = available - (showVersion ? label : 0)
    return { directory: projectLabel(directory, name, branch, room), showVersion }
  })

  return (
    <box
      width="100%"
      height={3}
      paddingTop={1}
      paddingLeft={2}
      paddingRight={2}
      flexDirection="row"
      flexShrink={0}
      gap={2}
    >
      <text fg={props.theme.textMuted} flexGrow={1} flexShrink={1} minWidth={0} height={1} wrapMode="none">
        {layout().directory}
      </text>
      <Show when={props.mcp}>
        {(item) => (
          <text fg={props.theme.text} flexShrink={0} wrapMode="none">
            <span
              style={{
                fg: item().failed ? props.theme.error : item().count ? props.theme.success : props.theme.textMuted,
              }}
            >
              ⊙{" "}
            </span>
            {item().count} MCP <span style={{ fg: props.theme.textMuted }}>/status</span>
          </text>
        )}
      </Show>
      <Show when={layout().showVersion}>
        <text fg={props.theme.textMuted} flexShrink={0} wrapMode="none">
          <span style={{ fg: props.theme.primary }}>◆</span> {version()}
        </text>
      </Show>
    </box>
  )
}

const tui: TuiPlugin = async (api) => {
  api.slots.register({
    order: 100,
    slots: {
      home_footer() {
        return <View api={api} />
      },
    },
  })
}

const plugin: BuiltinTuiPlugin = {
  id,
  tui,
}

export default plugin
