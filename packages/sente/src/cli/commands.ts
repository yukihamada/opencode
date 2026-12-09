import type { CommandModule } from "yargs"
// yargs always runs the default command's builder (even for --version or a bare --help)
// to assemble its own command/option list, so making this one lazy buys nothing and
// trips a yargs limitation where an async default-command builder leaves showHelp()'s
// internal `out` buffer empty. Keep it a static import; every other subcommand builder
// below stays lazy since yargs only invokes those when that specific command is selected.
import { TuiThreadCommand } from "./cmd/tui"

/**
 * Top-level command names and aliases other than the default `$0` (the TUI).
 * `test/cli/commands.test.ts` checks this list against every registered command.
 */
export const NAMES = new Set([
  "acp",
  "mcp",
  "attach",
  "run",
  "generate",
  "debug",
  "console",
  "providers",
  "auth",
  "agent",
  "upgrade",
  "uninstall",
  "serve",
  "web",
  "models",
  "stats",
  "open",
  "export",
  "import",
  "github",
  "pr",
  "session",
  "plugin",
  "plug",
  "db",
  "hooks",
  "completion",
  "help",
])

const FULL_FLAGS = new Set(["-h", "--help", "-v", "--version", "--get-yargs-completions"])

/**
 * True when the arguments can only mean the default TUI command. Any argument that names a
 * command (even as an option value) falls back to loading every command, which is the old behavior.
 */
export function tuiOnly(args: readonly string[]) {
  for (const arg of args) {
    if (arg === "--") break
    if (FULL_FLAGS.has(arg) || NAMES.has(arg)) return false
  }
  return true
}

export async function all(): Promise<CommandModule<any, any>[]> {
  const [
    { AcpCommand },
    { McpCommand },
    { AttachCommand },
    { RunCommand },
    { GenerateCommand },
    { DebugCommand },
    { ConsoleCommand },
    { ProvidersCommand },
    { AgentCommand },
    { UpgradeCommand },
    { UninstallCommand },
    { ServeCommand },
    { WebCommand },
    { ModelsCommand },
    { StatsCommand },
    { OpenCommand },
    { ExportCommand },
    { ImportCommand },
    { GithubCommand },
    { PrCommand },
    { SessionCommand },
    { PluginCommand },
    { DbCommand },
    { HooksCommand },
  ] = await Promise.all([
    import("./cmd/acp"),
    import("./cmd/mcp"),
    import("./cmd/attach"),
    import("./cmd/run"),
    import("./cmd/generate"),
    import("./cmd/debug"),
    import("./cmd/account"),
    import("./cmd/providers"),
    import("./cmd/agent"),
    import("./cmd/upgrade"),
    import("./cmd/uninstall"),
    import("./cmd/serve"),
    import("./cmd/web"),
    import("./cmd/models"),
    import("./cmd/stats"),
    import("./cmd/open"),
    import("./cmd/export"),
    import("./cmd/import"),
    import("./cmd/github"),
    import("./cmd/pr"),
    import("./cmd/session"),
    import("./cmd/plug"),
    import("./cmd/db"),
    import("./cmd/hooks"),
  ])
  return [
    AcpCommand,
    McpCommand,
    TuiThreadCommand,
    AttachCommand,
    RunCommand,
    GenerateCommand,
    DebugCommand,
    ConsoleCommand,
    ProvidersCommand,
    AgentCommand,
    UpgradeCommand,
    UninstallCommand,
    ServeCommand,
    WebCommand,
    ModelsCommand,
    StatsCommand,
    OpenCommand,
    ExportCommand,
    ImportCommand,
    GithubCommand,
    PrCommand,
    SessionCommand,
    PluginCommand,
    DbCommand,
    HooksCommand,
  ] as CommandModule<any, any>[]
}

export async function load(args: readonly string[]) {
  if (process.env.SENTE_EAGER_COMMANDS === "1" || !tuiOnly(args)) return all()
  return [TuiThreadCommand] as CommandModule<any, any>[]
}

export * as CliCommands from "./commands"
