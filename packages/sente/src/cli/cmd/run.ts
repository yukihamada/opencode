import type { PermissionV1 } from "@sente-ai/core/v1/permission"
import { FSUtil } from "@sente-ai/core/fs-util"
import { PersistentCommand } from "@sente-ai/core/session/persistent"
// CLI entry point for `opencode run` and `opencode --mini`.
//
// Handles three modes:
//   1. Non-interactive (default): sends a single prompt, streams events to
//      stdout, and exits when the session goes idle.
//   2. Interactive local (`opencode --mini`): boots the split-footer direct mode
//      with an in-process server (no external HTTP).
//   3. Interactive attach (`opencode --mini --attach`): connects to a running
//      opencode server and runs interactive mode against it.
//
// Also supports `--command` for slash-command execution, `--format json` for
// raw event streaming, `--continue` / `--session` for session resumption,
// and `--fork` for forking before continuing.
import type { Argv } from "yargs"
import path from "path"
import { pathToFileURL } from "url"
import { open } from "node:fs/promises"
import { Effect } from "effect"
import { UI } from "../ui"
import { effectCmd } from "../effect-cmd"
import { EOL } from "os"
import { Filesystem } from "@/util/filesystem"
import { createSenteClient, type SenteClient, type ToolPart } from "@sente-ai/sdk/v2"
import { FormatError, FormatUnknownError } from "../error"
import { INTERACTIVE_INPUT_ERROR, readRunStdin, resolveInteractiveStdin } from "./run/runtime.stdin"
import { ExitCode, diagnostic, exitCodeForError } from "../exit-code"
import { flushAndExit } from "../stdout-drain"
import { Unattended } from "@/permission/unattended"
import { ShellSandbox } from "@/tool/shell/sandbox"
import { ShellID } from "@/tool/shell/id"

type ModelInput = Parameters<SenteClient["session"]["prompt"]>[0]["model"]

function pick(value: string | undefined): ModelInput | undefined {
  if (!value) return undefined
  const [providerID, ...rest] = value.split("/")
  return {
    providerID,
    modelID: rest.join("/"),
  } as ModelInput
}

function resolveRunInput(value?: string, piped?: string): string | undefined {
  if (!value) {
    return piped
  }

  if (!piped) {
    return value
  }

  return value + "\n" + piped
}

type FilePart = {
  type: "file"
  url: string
  filename: string
  mime: string
}

const ATTACH_FILE_MAX_BYTES = 10 * 1024 * 1024

type Inline = {
  icon: string
  title: string
  description?: string
}

type SessionInfo = {
  id: string
  title?: string
  directory?: string
  metadata?: Record<string, unknown>
  /** Made (created or forked) by this run rather than an existing session it joined. */
  created?: boolean
}

function inline(info: Inline) {
  const suffix = info.description ? UI.Style.TEXT_DIM + ` ${info.description}` + UI.Style.TEXT_NORMAL : ""
  UI.println(UI.Style.TEXT_NORMAL + info.icon, UI.Style.TEXT_NORMAL + info.title + suffix)
}

function block(info: Inline, output?: string) {
  UI.empty()
  inline(info)
  if (!output?.trim()) return
  UI.println(output)
  UI.empty()
}

function formatRunError(error: unknown) {
  return FormatError(error) ?? FormatUnknownError(error)
}

type RunMetric = {
  sessionID: string
  directory: string
  model?: string
  agent?: string
  prompt: string
  outcome: "completed" | "error"
  error?: string
  exitCode: number
  startedAt: number
  durationMs: number
}

// Append-only JSONL ledger for model-completion-rate analysis. Recording is
// best-effort: a write failure must never break a run.
async function recordRunMetric(metric: RunMetric) {
  try {
    const { Global } = await import("@sente-ai/core/global")
    const file = path.join(Global.Path.state, "run-metrics.jsonl")
    const { mkdir, appendFile } = await import("node:fs/promises")
    await mkdir(path.dirname(file), { recursive: true })
    await appendFile(file, JSON.stringify(metric) + EOL)
  } catch {
    // best-effort only
  }
}

async function tool(part: ToolPart) {
  try {
    const { toolInlineInfo } = await import("./run/tool")
    const next = toolInlineInfo(part)
    if (next.mode === "block") {
      block(next, next.body)
      return
    }

    inline(next)
  } catch {
    inline({
      icon: "\u2699",
      title: part.tool,
    })
  }
}

async function toolError(part: ToolPart) {
  try {
    const { toolInlineInfo } = await import("./run/tool")
    const next = toolInlineInfo(part)
    inline({
      icon: "✗",
      title: `${next.title} failed`,
      ...(next.description && { description: next.description }),
    })
    return
  } catch {
    inline({
      icon: "✗",
      title: `${part.tool} failed`,
    })
  }
}

// How many refusals a non-interactive run answers with feedback before it gives up.
// The model normally adapts after one or two; past this it is retrying the same thing.
export const AUTO_REJECT_LIMIT = 8

export function autoRejectFeedback(what: string) {
  return [
    `Not executed: ${what} needs approval, and this run is non-interactive so nobody can approve it.`,
    "Do not retry it or an equivalent command. Continue with the tools that are allowed (reading, searching and editing files in the working directory).",
    "When you finish, say plainly what you could not run or verify because of this.",
  ].join(" ")
}

export const RunCommand = effectCmd({
  command: "run [message..]",
  describe: "run sente with a message",
  // --attach connects to a remote server (no local instance needed); the
  // default path runs an in-process server and needs the project instance.
  instance: (args) => !args.attach,
  // For --dir without --attach, load instance for the resolved target dir.
  // The handler also chdirs (preserving the legacy order: chdir → file resolution).
  directory: (args) => (args.dir && !args.attach ? path.resolve(process.cwd(), args.dir) : process.cwd()),
  builder: (yargs: Argv) =>
    yargs
      .positional("message", {
        describe: "message to send",
        type: "string",
        array: true,
        default: [],
      })
      .option("command", {
        describe: "the command to run, use message for args",
        type: "string",
      })
      .option("goal", {
        describe:
          "keep working until a reviewer agrees this condition is met (same as /goal); stops at --goal-budget, --goal-max-rounds, a repeated gap or a blocker; exits 8 if unmet",
        type: "string",
      })
      .option("persistent", {
        describe:
          "work on this task until verified, blocked or limited. Uses --goal-budget and --goal-max-rounds. Exits 8 if unmet",
        type: "string",
      })
      .option("persistent-resume", {
        describe: "resume a paused task in --session without resetting usage",
        type: "boolean",
      })
      .option("persistent-status", {
        describe: "inspect a Persistent task in --session without starting a turn",
        type: "boolean",
      })
      .option("persistent-for", {
        describe: "time limit for Persistent mode, e.g. 30m or 2h (max 24h)",
        type: "string",
      })
      .option("persistent-every", {
        describe: "rest between Persistent checks, e.g. 5m (minimum 10s)",
        type: "string",
      })
      .option("goal-budget", {
        describe: "USD the goal may spend, turns and reviews together, even with --auto (default 3, or SENTE_GOAL_BUDGET_USD)",
        type: "number",
      })
      .option("goal-max-rounds", {
        describe: "most automatic continuations for --goal or --persistent (default 20, or SENTE_GOAL_MAX_ROUNDS)",
        type: "number",
      })
      .option("continue", {
        alias: ["c"],
        describe: "continue the last session",
        type: "boolean",
      })
      .option("session", {
        alias: ["s"],
        describe: "session id to continue",
        type: "string",
      })
      .option("fork", {
        describe: "fork the session before continuing (requires --continue or --session)",
        type: "boolean",
      })
      .option("share", {
        type: "boolean",
        describe: "share the session",
      })
      .option("model", {
        type: "string",
        alias: ["m"],
        describe: "model to use in the format of provider/model",
      })
      .option("agent", {
        type: "string",
        describe: "agent to use",
      })
      .option("format", {
        type: "string",
        choices: ["default", "json"],
        default: "default",
        describe: "format: default (formatted) or json (raw JSON events)",
      })
      .option("file", {
        alias: ["f"],
        type: "string",
        array: true,
        describe: "file(s) to attach to message",
      })
      .option("title", {
        type: "string",
        describe: "title for the session (uses truncated prompt if no value provided)",
      })
      .option("attach", {
        type: "string",
        describe: "attach to a running sente server (e.g., http://localhost:4096)",
      })
      .option("password", {
        alias: ["p"],
        type: "string",
        describe: "basic auth password (defaults to SENTE_SERVER_PASSWORD)",
      })
      .option("username", {
        alias: ["u"],
        type: "string",
        describe: "basic auth username (defaults to SENTE_SERVER_USERNAME or 'sente')",
      })
      .option("dir", {
        type: "string",
        describe: "directory to run in, path on remote server if attaching",
      })
      .option("port", {
        type: "number",
        describe: "port for the local server (defaults to random port if no value provided)",
      })
      .option("variant", {
        type: "string",
        describe: "model variant (provider-specific reasoning effort, e.g., high, max, minimal)",
      })
      .option("thinking", {
        type: "boolean",
        describe: "show thinking blocks",
      })
      .option("mini", {
        type: "boolean",
        hidden: true,
        default: false,
      })
      .option("replay", {
        type: "boolean",
        default: true,
        hidden: true,
        describe: "replay interactive session history on resume and after resize (use --no-replay to disable)",
      })
      .option("replay-limit", {
        type: "number",
        hidden: true,
        describe: "cap visible interactive replay to the newest N messages",
      })
      .option("interactive", {
        alias: ["i"],
        type: "boolean",
        describe: "run in direct interactive split-footer mode",
        default: false,
      })
      .option("auto", {
        type: "boolean",
        describe: "auto-approve permissions that are not explicitly denied (dangerous!)",
        default: false,
      })
      .option("unattended", {
        type: "boolean",
        describe:
          "no one is watching: auto-approve only what the unattended policy allows (~/.config/sente/unattended.json, agent frontmatter sente.permissions; read-only by default), refuse the rest and exit 7",
        default: false,
      })
      .option("unattended-policy", {
        type: "string",
        describe: "policy file for --unattended (implies --unattended)",
      })
      .option("yolo", {
        type: "boolean",
        hidden: true,
        default: false,
      })
      .option("dangerously-skip-permissions", {
        type: "boolean",
        hidden: true,
        default: false,
      })
      .option("demo", {
        type: "boolean",
        default: false,
        hidden: true,
        describe: "enable direct interactive demo slash commands; pass one as the message to run it immediately",
      }),
  handler: Effect.fn("Cli.run")(function* (args) {
    const { Agent } = yield* Effect.promise(() => import("@/agent/agent"))
    const { RuntimeFlags } = yield* Effect.promise(() => import("@/effect/runtime-flags"))
    const { InstanceRef } = yield* Effect.promise(() => import("@/effect/instance-ref"))
    const { ServerAuth } = yield* Effect.promise(() => import("@/server/auth"))
    const agentSvc = yield* Agent.Service
    const flags = yield* RuntimeFlags.Service
    const localInstance = yield* InstanceRef
    // `--attach` talks to another machine's database; only warn about the local one.
    if (!args.attach) {
      const { Database } = yield* Effect.promise(() => import("@sente-ai/core/database/database"))
      const { DatabaseSibling } = yield* Effect.promise(() => import("@sente-ai/core/database/sibling"))
      const notice = yield* DatabaseSibling.startupNotice(Database.path())
      // stderr only: stdout stays the answer (or a pure event stream under --format json).
      if (notice)
        process.stderr.write(
          (args.format === "json"
            ? JSON.stringify({ type: "warning", level: "warn", timestamp: Date.now(), message: notice })
            : UI.Style.TEXT_WARNING_BOLD + "! " + UI.Style.TEXT_NORMAL + notice) + EOL,
        )
    }
    yield* Effect.promise(async () => {
      const rawMessage = [...args.message, ...(args["--"] || [])].join(" ")
      const interactive = args.mini
      // A one-shot run has nobody to act on an automatic todo follow-up, and the
      // extra billed turn would push it past its cost limit. Mark the process so
      // the in-process server skips the follow-up.
      if (!interactive) process.env.SENTE_NONINTERACTIVE = "1"
      const auto = args.auto || args.yolo || args["dangerously-skip-permissions"]
      const unattendedPolicy = args["unattended-policy"] || process.env["SENTE_UNATTENDED_POLICY"] || undefined
      const unattended = args.unattended || Boolean(unattendedPolicy) || process.env["SENTE_UNATTENDED"] === "1"
      const thinking = interactive ? (args.thinking ?? true) : (args.thinking ?? false)
      // Usage errors are the one class of failure that can fire before a session
      // exists. Under `--format json` they still go to stderr — stdout must stay
      // a pure event stream — but as a structured record so a caller can read
      // the reason without scraping ANSI off the terminal.
      async function die(message: string, code: ExitCode = ExitCode.User): Promise<never> {
        if (args.format === "json") {
          process.stderr.write(
            JSON.stringify({ type: "error", level: "fatal", timestamp: Date.now(), exitCode: code, message }) + EOL,
          )
        } else {
          UI.error(message)
        }
        return flushAndExit(code)
      }
      const dieInteractive = async (error: unknown): Promise<never> => {
        if (error instanceof Error && error.message === INTERACTIVE_INPUT_ERROR) {
          await die(error.message)
        }

        throw error
      }

      let message = [...args.message, ...(args["--"] || [])]
        .map((arg) => (arg.includes(" ") ? `"${arg.replace(/"/g, '\\"')}"` : arg))
        .join(" ")

      // `--goal <condition>` is `--command goal [--budget N] [--max-rounds N] <condition>`. The
      // limits travel in the command arguments, so they reach an --attach server too.
      const resume = args["persistent-resume"]
      const inspect = args["persistent-status"]
      const persistent = args.persistent !== undefined || resume
      if (
        inspect &&
        (!args.session ||
          persistent ||
          args.continue ||
          args.fork ||
          args.command ||
          args.goal !== undefined ||
          rawMessage.trim() ||
          args.file?.length ||
          args.share ||
          interactive)
      )
        await die("--persistent-status needs --session with no other task, message or attachments")
      for (const key of ["persistent-for", "persistent-every"] as const) {
        const value = args[key]
        if (value !== undefined && (typeof value !== "string" || /\s/.test(value)))
          await die(`--${key} needs a single duration such as 30m`)
      }
      if (persistent && typeof args.persistent !== "string" && !resume) await die("--persistent needs exactly one task")
      if (persistent && args.goal !== undefined) await die("--persistent cannot be used with --goal")
      if (!persistent && (args["persistent-for"] !== undefined || args["persistent-every"] !== undefined))
        await die("--persistent-for and --persistent-every need --persistent or --persistent-resume")
      if (
        resume &&
        (!args.session || args.fork || args.persistent !== undefined || rawMessage.trim() || args.file?.length)
      )
        await die("--persistent-resume needs --session and no new task, fork or attachments")
      if (args.goal !== undefined || persistent) {
        if (args.command) await die(`${persistent ? "--persistent" : "--goal"} cannot be used with --command`)
        if (!resume && !(args.persistent ?? args.goal)?.trim())
          await die(persistent ? "--persistent needs a task" : "--goal needs a condition")
        const rounds = args["goal-max-rounds"]
        if (rounds !== undefined && (!Number.isInteger(rounds) || rounds < 1))
          await die("--goal-max-rounds must be a positive integer")
        const budget = args["goal-budget"]
        if (budget !== undefined && !(Number.isFinite(budget) && budget > 0)) await die("--goal-budget must be a positive amount")
        args.command = persistent ? "persistent" : "goal"
        // `--loop`: --goal always means the built-in loop, even next to a user's own goal command.
        message = [
          ...(persistent ? (resume ? ["resume"] : []) : ["--loop"]),
          ...(args["persistent-for"] !== undefined ? [`--for=${args["persistent-for"]}`] : []),
          ...(args["persistent-every"] !== undefined ? [`--every=${args["persistent-every"]}`] : []),
          ...(budget !== undefined ? [`--budget ${budget}`] : []),
          ...(rounds !== undefined ? [`--max-rounds ${rounds}`] : []),
          ...(persistent && !resume ? ["--"] : []),
          [args.persistent ?? args.goal ?? "", persistent ? rawMessage : message]
            .filter((item) => item.trim())
            .join("\n\n"),
        ].join(" ")
      } else if (args["goal-max-rounds"] !== undefined || args["goal-budget"] !== undefined) {
        await die("--goal-max-rounds and --goal-budget need --goal or --persistent")
      }

      if (interactive && args.command) {
        await die("--mini cannot be used with --command")
      }

      if (interactive && args._?.[0] !== "mini") {
        await die("--mini must be used without the run subcommand")
      }

      if (args.demo && !interactive) {
        await die("--demo requires --mini")
      }

      if (interactive && args.format === "json") {
        await die("--mini cannot be used with --format json")
      }

      if (args["replay-limit"] !== undefined && !interactive) {
        await die("--replay-limit requires --mini")
      }

      if (
        args["replay-limit"] !== undefined &&
        (!Number.isInteger(args["replay-limit"]) || args["replay-limit"] <= 0)
      ) {
        await die("--replay-limit must be a positive integer")
      }

      if (interactive && !process.stdout.isTTY) {
        await die("--mini requires a TTY stdout")
      }

      if (unattended && auto) {
        await die("--unattended cannot be combined with --auto/--yolo: pick the allowlist or the blanket approval")
      }

      if (unattended && interactive) {
        await die("--unattended is for non-interactive runs")
      }

      if (unattended && args.attach) {
        await die("--unattended cannot enforce its policy on a remote server (--attach)")
      }

      // Confined execution needs the tool to run in this process, and is only for runs nobody can answer.
      // On by default where Seatbelt exists (macOS): otherwise a run refuses to execute its own checks
      // (`python3 x.py`, `sh verify.sh`) and finishes unverified. SENTE_SHELL_SANDBOX=0 turns it off.
      const sandbox = process.env["SENTE_SHELL_SANDBOX"]
      if (sandbox !== "0" && !interactive && !args.attach && !unattended) {
        if (!ShellSandbox.enable() && sandbox === "1")
          process.stderr.write("SENTE_SHELL_SANDBOX=1 ignored: sandbox-exec is not available" + EOL)
      }

      if (interactive) {
        try {
          resolveInteractiveStdin().cleanup?.()
        } catch (error) {
          await dieInteractive(error)
        }
      }

      const replay = args.replay === false ? false : args.replay || args["replay-limit"] !== undefined

      const root = Filesystem.resolve(process.env.PWD ?? process.cwd())
      const directory = await (async () => {
        if (!args.dir) return args.attach ? undefined : root
        if (args.attach) return args.dir

        try {
          process.chdir(path.isAbsolute(args.dir) ? args.dir : path.join(root, args.dir))
          return process.cwd()
        } catch {
          await die("Failed to change directory to " + args.dir)
        }
      })()
      const attachHeaders = args.attach
        ? ServerAuth.headers({ password: args.password, username: args.username })
        : undefined
      const attachSDK = (dir?: string) => {
        return createSenteClient({
          baseUrl: args.attach!,
          directory: dir,
          headers: attachHeaders,
        })
      }

      const files: FilePart[] = []
      if (args.file) {
        const list = Array.isArray(args.file) ? args.file : [args.file]

        for (const filePath of list) {
          const resolvedPath = path.resolve(args.attach ? root : (directory ?? root), filePath)
          if (!(await Filesystem.exists(resolvedPath))) {
            await die(`File not found: ${filePath}`)
          }

          const stat = Filesystem.stat(resolvedPath)
          const isDirectory = stat?.isDirectory() ?? false
          if (args.attach && isDirectory) {
            await die(`Cannot attach local directory without a shared filesystem: ${filePath}`)
          }

          const content = await (async () => {
            if (!args.attach) return
            const handle = await open(resolvedPath, "r")
            try {
              const opened = await handle.stat()
              if (!opened.isFile() || Number(opened.size) > ATTACH_FILE_MAX_BYTES) {
                await die(`Cannot attach local file larger than 10 MiB or a special file: ${filePath}`)
              }
              if (opened.size === 0) return Buffer.alloc(0)
              const buffer = Buffer.alloc(Number(opened.size))
              let offset = 0
              while (offset < buffer.length) {
                const read = await handle.read(buffer, offset, buffer.length - offset, offset)
                if (read.bytesRead === 0) break
                offset += read.bytesRead
              }
              return buffer.subarray(0, offset)
            } finally {
              await handle.close()
            }
          })()
          const detected = FSUtil.mimeType(resolvedPath)
          const text = content?.toString("utf8")
          const mime = !args.attach
            ? isDirectory
              ? "application/x-directory"
              : "text/plain"
            : content && text !== undefined && Buffer.from(text, "utf8").equals(content)
              ? "text/plain"
              : detected

          files.push({
            type: "file",
            url: content ? `data:${mime};base64,${content.toString("base64")}` : pathToFileURL(resolvedPath).href,
            filename: path.basename(resolvedPath),
            mime,
          })
        }
      }

      const piped = await readRunStdin({ hasMessage: Boolean(message?.trim()) })
      message = resolveRunInput(message, piped) ?? ""
      if (persistent) {
        if (resume && piped?.trim()) await die("--persistent-resume does not accept piped text")
        const parsed = PersistentCommand.parse(message, "en")
        if (parsed.type === "invalid") await die(parsed.reason)
        if (parsed.type !== (resume ? "resume" : "set")) await die("Invalid Persistent task")
      }
      const initialInput = resolveRunInput(rawMessage, piped)

      if (inspect && piped?.trim()) await die("--persistent-status does not accept piped text")
      if (message.trim().length === 0 && !args.command && !interactive && !inspect) {
        await die("You must provide a message or a command")
      }

      if (args.fork && !args.continue && !args.session) {
        await die("--fork requires --continue or --session")
      }

      const rules: PermissionV1.Ruleset = interactive
        ? []
        : [
            {
              permission: "question",
              action: "deny",
              pattern: "*",
            },
            {
              permission: "plan_enter",
              action: "deny",
              pattern: "*",
            },
            {
              permission: "plan_exit",
              action: "deny",
              pattern: "*",
            },
          ]

      function title() {
        // A one-shot run has no session list to pick from, so naming the session
        // must not cost a second model request. `--title <text>` still wins.
        if (args.title === undefined && interactive) return
        if (args.title) return args.title
        return message.slice(0, 50) + (message.length > 50 ? "..." : "") || undefined
      }

      async function session(sdk: SenteClient): Promise<SessionInfo | undefined> {
        if (args.session) {
          const current = await sdk.session
            .get({
              sessionID: args.session,
            })
            .catch(() => undefined)

          if (!current?.data) return await die("Session not found")

          if (args.fork) {
            const forked = await sdk.session.fork({
              sessionID: args.session,
            })
            const id = forked.data?.id
            if (!id) {
              return
            }

            return {
              id,
              created: true,
              title: forked.data?.title ?? current.data.title,
              directory: forked.data?.directory ?? current.data.directory,
            }
          }

          return {
            id: current.data.id,
            title: current.data.title,
            directory: current.data.directory,
            metadata: current.data.metadata,
          }
        }

        const base = args.continue ? (await sdk.session.list()).data?.find((item) => !item.parentID) : undefined

        if (base && args.fork) {
          const forked = await sdk.session.fork({
            sessionID: base.id,
          })
          const id = forked.data?.id
          if (!id) {
            return
          }

          return {
            id,
            created: true,
            title: forked.data?.title ?? base.title,
            directory: forked.data?.directory ?? base.directory,
          }
        }

        if (base) {
          return {
            id: base.id,
            title: base.title,
            directory: base.directory,
            metadata: base.metadata,
          }
        }

        const name = title()
        const result = await sdk.session.create({
          title: name,
          permission: [...rules],
        })
        const id = result.data?.id
        if (!id) {
          return
        }

        return {
          id,
          created: true,
          title: result.data?.title ?? name,
          directory: result.data?.directory,
        }
      }

      async function share(sdk: SenteClient, sessionID: string) {
        const cfg = await sdk.config.get()
        if (!cfg.data) return
        if (cfg.data.share !== "auto" && !flags.autoShare && !args.share) return
        const res = await sdk.session.share({ sessionID }).catch((error) => {
          if (error instanceof Error && error.message.includes("disabled")) {
            diag("warn", error.message)
          }
          return { error }
        })
        if (!res.error && "data" in res && res.data?.share?.url) {
          diag("info", res.data.share.url, { url: res.data.share.url })
        }
      }

      async function createFreshSession(
        sdk: SenteClient,
        input: { agent: string | undefined; model: ModelInput | undefined; variant: string | undefined },
      ): Promise<SessionInfo> {
        const result = await sdk.session.create({
          title: args.title !== undefined && args.title !== "" ? args.title : undefined,
          agent: input.agent,
          model: input.model
            ? {
                providerID: input.model.providerID,
                id: input.model.modelID,
                variant: input.variant,
              }
            : undefined,
          permission: [...rules],
        })
        const id = result.data?.id
        if (!id) {
          throw new Error("Failed to create session")
        }

        void share(sdk, id).catch(() => {})
        return {
          id,
          title: result.data?.title,
        }
      }

      async function current(sdk: SenteClient): Promise<string> {
        if (!args.attach) {
          return directory ?? root
        }

        const next = await sdk.path
          .get()
          .then((x) => x.data?.directory)
          .catch(() => undefined)
        if (next) {
          return next
        }

        return await die("Failed to resolve remote directory")
      }

      // Diagnostics (warnings, share URLs, permission notices) go to stderr in
      // both formats. Under `--format json` they become structured records so a
      // machine consumer never has to scrape ANSI-styled prose off stderr:
      // stdout stays a pure event stream, stderr stays a pure diagnostic stream.
      //
      // Declared on the outer scope because agent/fallback warnings fire before
      // a session is resolved; `sessionID` is simply omitted for those.
      function diag(level: "warn" | "info", message: string, data?: Record<string, unknown>) {
        if (args.format === "json") {
          process.stderr.write(JSON.stringify(diagnostic(level, message, { sessionID, data })) + EOL)
          return
        }
        const style = level === "warn" ? UI.Style.TEXT_WARNING_BOLD : UI.Style.TEXT_INFO_BOLD
        UI.println(style + (level === "warn" ? "!  " : "~  ") + UI.Style.TEXT_NORMAL + message)
      }

      let sessionID: string | undefined

      async function localAgent() {
        if (!args.agent) return undefined
        const name = args.agent

        const entry = await Effect.runPromise(
          agentSvc.get(name).pipe(Effect.provideService(InstanceRef, localInstance)),
        )
        if (!entry) {
          diag("warn", `agent "${name}" not found. Falling back to default agent`, { agent: name })
          return undefined
        }
        if (entry.mode === "subagent") {
          diag("warn", `agent "${name}" is a subagent, not a primary agent. Falling back to default agent`, {
            agent: name,
          })
          return undefined
        }
        return name
      }

      async function attachAgent(sdk: SenteClient) {
        if (!args.agent) return undefined
        const name = args.agent

        const modes = await sdk.app
          .agents(undefined, { throwOnError: true })
          .then((x) => x.data ?? [])
          .catch(() => undefined)

        if (!modes) {
          diag("warn", `failed to list agents from ${args.attach}. Falling back to default agent`, {
            relay: args.attach,
          })
          return undefined
        }

        const agent = modes.find((a) => a.name === name)
        if (!agent) {
          diag("warn", `agent "${name}" not found. Falling back to default agent`, { agent: name })
          return undefined
        }

        if (agent.mode === "subagent") {
          diag("warn", `agent "${name}" is a subagent, not a primary agent. Falling back to default agent`, {
            agent: name,
          })
          return undefined
        }

        return name
      }

      async function pickAgent(sdk: SenteClient) {
        if (!args.agent) return undefined
        if (args.attach) {
          return attachAgent(sdk)
        }

        return localAgent()
      }

      async function execute(sdk: SenteClient) {
        if (persistent) {
          const commands = await sdk.command.list()
          if (
            !commands.data?.some(
              (cmd) => cmd.name === "persistent" && cmd.description === PersistentCommand.DESCRIPTION,
            )
          )
            return await die(
              "The built-in /persistent command is unavailable. Check the server version and custom commands.",
            )
        }
        const sess = await session(sdk)
        if (!sess?.id) return await die("Session not found")
        sessionID = sess.id

        function emit(type: string, data: Record<string, unknown>) {
          if (args.format === "json") {
            process.stdout.write(
              JSON.stringify({
                type,
                timestamp: Date.now(),
                sessionID,
                ...data,
              }) + EOL,
            )
            return true
          }
          return false
        }

        if (inspect || (!args.attach && sess.metadata?.goal)) {
          const { SessionGoal } = await import("../../session/goal")
          const goal = SessionGoal.read(sess.metadata)
          if (inspect) {
            if (!goal?.persistent) return await die("No Persistent task in this session", ExitCode.GoalUnmet)
            if (!emit("goal", { goal })) process.stdout.write(SessionGoal.describe(goal) + EOL)
            return undefined
          }
          const { Persistent } = await import("../../session/persistent")
          if (Persistent.ownedElsewhere(goal))
            return await die(
              "Persistent is running in another process. Send changes from the original session, or use --persistent-status.",
            )
        }

        // A rejected request can report the same failure over HTTP and the event stream.
        // In JSON mode the first route supplies both the record and the process exit code.
        let requestRejected = false
        let emittedSessionErrorCode: ExitCode | undefined
        let pendingAbort: unknown
        function reportRequestError(error: unknown) {
          requestRejected = true
          if (emittedSessionErrorCode !== undefined) return emittedSessionErrorCode
          const code = exitCodeForError(error)
          if (!emit("error", { error, exitCode: code })) UI.error(formatRunError(error))
          return code
        }

        // Consume one subscribed event stream for the active session and mirror it
        // to stdout/UI. `client` is passed explicitly because attach mode may
        // rebind the SDK to the session's directory after the subscription is
        // created, and replies issued from inside the loop must use that client.
        async function loop(client: SenteClient, events: Awaited<ReturnType<typeof sdk.event.subscribe>>) {
          const toggles = new Map<string, boolean>()
          const sessions = new Set([sessionID])
          let error: string | undefined
          // Raw error objects are kept so the process can exit with a code the
          // caller can branch on. The first fatal error wins — later ones are
          // still printed, but they don't downgrade the classification.
          let code: ExitCode | undefined
          let refused = 0

          for await (const event of events.stream) {
            if (event.type === "session.created" && event.properties.info.parentID) {
              if (sessions.has(event.properties.info.parentID)) sessions.add(event.properties.info.id)
            }

            if (
              event.type === "message.updated" &&
              event.properties.sessionID === sessionID &&
              event.properties.info.role === "assistant" &&
              args.format !== "json" &&
              toggles.get("start") !== true
            ) {
              UI.empty()
              UI.println(`> ${event.properties.info.agent} · ${event.properties.info.modelID}`)
              UI.empty()
              toggles.set("start", true)
            }

            if (event.type === "message.part.updated") {
              const part = event.properties.part
              if (part.sessionID !== sessionID) continue

              if (part.type === "tool" && (part.state.status === "completed" || part.state.status === "error")) {
                if (emit("tool_use", { part })) continue
                if (part.state.status === "completed") {
                  await tool(part)
                  continue
                }
                await toolError(part)
                UI.error(part.state.error)
              }

              if (
                part.type === "tool" &&
                part.tool === "task" &&
                part.state.status === "running" &&
                args.format !== "json"
              ) {
                if (toggles.get(part.id) === true) continue
                await tool(part)
                toggles.set(part.id, true)
              }

              if (part.type === "step-start") {
                if (emit("step_start", { part })) continue
              }

              if (part.type === "step-finish") {
                if (emit("step_finish", { part })) continue
              }

              if (part.type === "text" && part.time?.end) {
                // The goal's closing line is reported once, with the outcome (stderr, or the
                // `goal` event with --format json); keep the answer stream to the answer.
                if (typeof part.metadata?.goal === "object") continue
                // A continuation is a synthetic user prompt, not an answer.
                if (part.synthetic && part.metadata?.source === "goal") continue
                if (emit("text", { part })) continue
                const text = part.text.trim()
                if (!text) continue
                if (!process.stdout.isTTY) {
                  process.stdout.write(text + EOL)
                  continue
                }
                UI.empty()
                UI.println(text)
                UI.empty()
              }

              if (part.type === "reasoning" && part.time?.end && thinking) {
                if (emit("reasoning", { part })) continue
                const text = part.text.trim()
                if (!text) continue
                const line = `Thinking: ${text}`
                if (process.stdout.isTTY) {
                  UI.empty()
                  UI.println(`${UI.Style.TEXT_DIM}\u001b[3m${line}\u001b[0m${UI.Style.TEXT_NORMAL}`)
                  UI.empty()
                  continue
                }
                process.stdout.write(line + EOL)
              }
            }

            if (event.type === "session.error") {
              const props = event.properties
              if (props.sessionID !== sessionID || !props.error) continue
              if (args.format === "json" && requestRejected) continue
              // A deadline can abort a provider stream before the command
              // returns its outcome. Let the matching paused task explain
              // that interruption. Real provider errors still surface here.
              if (persistent && props.error.name === "MessageAbortedError") {
                pendingAbort = props.error
                continue
              }
              let err = String(props.error.name)
              if ("data" in props.error && props.error.data && "message" in props.error.data) {
                err = String(props.error.data.message)
              }
              error = error ? error + EOL + err : err
              const eventCode = exitCodeForError(props.error)
              code = code ?? eventCode
              if (emit("error", { error: props.error, exitCode: eventCode })) {
                emittedSessionErrorCode ??= eventCode
                continue
              }
              UI.error(err)
            }

            if (
              event.type === "session.status" &&
              event.properties.sessionID === sessionID &&
              event.properties.status.type === "idle"
            ) {
              break
            }

            if (event.type === "permission.asked") {
              const permission = event.properties
              if (!sessions.has(permission.sessionID)) continue

              // A shell command the tool offered for confinement: approve it on that condition
              // instead of refusing it, so the agent can run and check its own work.
              const token = permission.metadata?.["sandbox"]
              if (!auto && permission.permission === ShellID.ToolID && typeof token === "string" && ShellSandbox.enabled()) {
                ShellSandbox.granted.add(token)
                diag("info", `permission requested: bash (${permission.patterns.join(", ")}); running sandboxed`, {
                  permission: permission.permission,
                  patterns: permission.patterns,
                })
                await client.permission.reply({ requestID: permission.id, reply: "once" })
                continue
              }

              if (auto) {
                await client.permission.reply({
                  requestID: permission.id,
                  reply: "once",
                })
              } else {
                refused++
                const what = `${permission.permission} (${permission.patterns.join(", ")})`
                diag("warn", `permission requested: ${what}; auto-rejecting`, {
                  permission: permission.permission,
                  patterns: permission.patterns,
                })
                // A bare reject ends the turn: the run would exit 0 having done
                // nothing, with no word from the model. Nobody is here to ask, so
                // tell the model why and let it finish the work another way.
                if (refused <= AUTO_REJECT_LIMIT) {
                  await client.permission.reply({
                    requestID: permission.id,
                    reply: "reject",
                    message: autoRejectFeedback(what),
                  })
                  continue
                }
                const stopped = `stopped after ${refused} actions this run is not allowed to take; last: ${what}`
                error = error ? error + EOL + stopped : stopped
                code = code ?? ExitCode.PermissionDenied
                if (!emit("error", { error: { name: "PermissionDenied", data: { message: stopped } }, exitCode: code }))
                  UI.error(stopped)
                await client.permission.reply({
                  requestID: permission.id,
                  reply: "reject",
                })
              }
            }
          }
          return { error, code }
        }
        const cwd = args.attach ? (directory ?? sess.directory ?? (await current(sdk))) : (directory ?? root)
        const client = args.attach ? attachSDK(cwd) : sdk

        // Validate agent if specified
        const agent = await pickAgent(client)

        await share(client, sessionID)

        if (!interactive) {
          // Under --attach the server outlives this run: lease the session as one-shot so a shell command
          // that outlives its timeout is waited for in-turn, and clean up after the run. A local run is
          // recognised by SENTE_NONINTERACTIVE, and disposing its instance stops what is left.
          const { holdOneShot, LeaseError, leaseDisabled } = await import("./run/runtime.oneshot")
          const { MessageID } = await import("@/session/schema")
          // Without the lease the server would promise the model a notification this run never waits
          // for, so a failed lease stops the run (before any prompt) instead of risking that.
          // The run's own user message ID: the lease names it, so only this run's turn counts as one-shot.
          const turn = MessageID.ascending()
          const hold =
            args.attach && sessionID
              ? await holdOneShot({
                  client,
                  sessionID,
                  owned: Boolean(sess.created),
                  message: turn,
                  lease: !leaseDisabled(),
                  warn: (text) => diag("warn", text),
                }).catch(async (error: unknown) => {
                  if (!(error instanceof LeaseError)) throw error
                  return await die(
                    `${error.message}. Retry, or run with SENTE_SHELL_TIMEOUT_BACKGROUND=0 to go on without it (also set it on the server so timed-out commands are stopped rather than left unawaited).`,
                    ExitCode.Network,
                  )
                })
              : undefined
          const release = async () => {
            const result = await hold?.release()
            // Left its own background commands unfinished (stopped them in its own session, or left them
            // running in a joined one): the run's work is not done.
            if (result?.unfinished.length && !process.exitCode) process.exitCode = ExitCode.Unfinished
          }
          // Whatever ends the run (an error thrown by a request included), drop the lease.
          try {
            const events = await client.event.subscribe()
            const completed = loop(client, events).catch((e) => {
              console.error(e)
              return { error: String(e), code: ExitCode.Other as ExitCode }
            })
            const startedAt = Date.now()
            let recorded = false
            async function record(outcome: "completed" | "error", error?: string, exitCode = 0) {
              if (args.attach || recorded) return
              recorded = true
              await recordRunMetric({
                sessionID: sessionID!,
                directory: cwd,
                model: args.model,
                agent,
                prompt: message,
                outcome,
                error,
                exitCode,
                startedAt,
                durationMs: Date.now() - startedAt,
              })
            }
            async function finish() {
              const result = await completed
              await release()
              if (result?.error) process.exitCode = result.code ?? ExitCode.Other
              if (pendingAbort && !result?.error && process.exitCode !== ExitCode.GoalUnmet) {
                const code = reportRequestError(pendingAbort)
                process.exitCode = code
                return await record("error", formatRunError(pendingAbort), code)
              }
              await record(
                result?.error ? "error" : "completed",
                result?.error,
                typeof process.exitCode === "number" ? process.exitCode : 0,
              )
            }

            if (args.command) {
              const sent = Date.now()
              const result = await client.session.command({
                sessionID,
                messageID: turn,
                agent,
                model: args.model,
                command: args.command,
                arguments: message,
                variant: args.variant,
                ...(persistent && files.length ? { parts: files } : {}),
              })
              if (result.error) {
                const code = reportRequestError(result.error)
                process.exitCode = code
                await release()
                await record("error", formatRunError(result.error), typeof code === "number" ? code : 1)
                return
              }
              if (args.goal !== undefined || persistent) {
                // The command returns once the goal loop is done. Say how it ended, and exit
                // non-zero unless the reviewer agreed the condition is met.
                const { SessionGoal } = await import("../../session/goal")
                const info = await client.session.get({ sessionID }).catch(() => undefined)
                const goal = SessionGoal.read(info?.data?.metadata)
                // An attached server can have a different clock. Match this
                // invocation, never the result of an older completed task.
                if (persistent && goal?.persistent?.runID !== turn) {
                  diag(
                    "warn",
                    `No Persistent task was started. Check with sente run --session ${sessionID} --persistent-status`,
                  )
                  await release()
                  process.exitCode = ExitCode.GoalUnmet
                  return await record("error", "Persistent task not started", ExitCode.GoalUnmet)
                }
                if (goal && !emit("goal", { goal })) {
                  process.stderr.write(SessionGoal.settledNote(goal) + EOL)
                  if (goal.persistent && goal.status === "paused" && !PersistentCommand.atCeiling(goal)) {
                    const flags = PersistentCommand.requiredLimits(goal).map((key) =>
                      key === "--for" ? "--persistent-for <duration>" : `--goal-${key.slice(2)} <total>`,
                    )
                    process.stderr.write(
                      [`sente run --session ${sessionID} --persistent-resume`, ...flags].join(" ") + EOL,
                    )
                  }
                }
                if (goal?.status !== "complete") process.exitCode = ExitCode.GoalUnmet
              }
              // A /goal that started no turn (no reviewer model, show, clear) never makes the
              // session busy, so no idle event would ever arrive to end the wait.
              const ran =
                (args.command !== "goal" && args.command !== "persistent") ||
                (result.data?.info.role === "assistant" && result.data.info.time.created >= sent)
              if (!ran) {
                await record("completed", undefined, typeof process.exitCode === "number" ? process.exitCode : 0)
                return
              }
              await finish()
              return
            }

            const model = pick(args.model)
            const result = await client.session.prompt({
              sessionID,
              messageID: turn,
              agent,
              model,
              variant: args.variant,
              parts: [...files, { type: "text", text: message }],
            })
            if (result.error) {
              const code = reportRequestError(result.error)
              process.exitCode = code
              await release()
              await record("error", formatRunError(result.error), typeof code === "number" ? code : 1)
              return
            }
            await finish()
            return
          } finally {
            await release()
          }
        }

        const model = pick(args.model)
        const { runInteractiveMode } = await import("./run/runtime")
        try {
          await runInteractiveMode({
            sdk: client,
            directory: cwd,
            sessionID,
            sessionTitle: sess.title,
            resume: Boolean(args.session || args.continue) && !args.fork,
            replay,
            replayLimit: args["replay-limit"],
            agent,
            model,
            variant: args.variant,
            files,
            initialInput,
            createSession: createFreshSession,
            thinking,
            backgroundSubagents: flags.experimentalBackgroundSubagents,
            demo: args.demo,
          })
        } catch (error) {
          await dieInteractive(error)
        }
        return
      }

      if (interactive && !args.attach && !args.session && !args.continue) {
        const model = pick(args.model)
        const { runInteractiveLocalMode } = await import("./run/runtime")
        const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const { Server } = await import("@/server/server")
          const request = new Request(input, init)
          const headers = new Headers(request.headers)
          const auth = ServerAuth.header()
          if (auth) headers.set("Authorization", auth)
          return Server.Default().app.fetch(new Request(request, { headers }))
        }) as typeof globalThis.fetch

        try {
          return await runInteractiveLocalMode({
            directory: directory ?? root,
            fetch: fetchFn,
            resolveAgent: localAgent,
            session,
            share,
            createSession: createFreshSession,
            agent: args.agent,
            model,
            variant: args.variant,
            replay,
            replayLimit: args["replay-limit"],
            files,
            initialInput,
            thinking,
            backgroundSubagents: flags.experimentalBackgroundSubagents,
            demo: args.demo,
          })
        } catch (error) {
          await dieInteractive(error)
        }
      }

      if (args.attach) {
        const sdk = attachSDK(directory)
        return await execute(sdk)
      }

      if (unattended) {
        let agentPermissions: unknown
        if (args.agent) {
          const entry = await Effect.runPromise(
            agentSvc.get(args.agent).pipe(Effect.provideService(InstanceRef, localInstance)),
          )
          const sente = (entry?.options as Record<string, unknown> | undefined)?.["sente"]
          if (sente && typeof sente === "object") agentPermissions = (sente as Record<string, unknown>)["permissions"]
        }
        let policy: Unattended.Policy
        try {
          policy = Unattended.resolve({ file: unattendedPolicy, agent: args.agent, agentPermissions })
        } catch (error) {
          return await die(error instanceof Error ? error.message : String(error))
        }
        const log = Unattended.defaultLogPath()
        Unattended.activate(policy, {
          log,
          onDecision: (decision) => {
            if (decision.allow) return
            diag(
              "warn",
              `unattended: refused ${decision.permission} "${decision.pattern ?? "*"}" — ${decision.reason}`,
              {
                permission: decision.permission,
                pattern: decision.pattern,
                danger: decision.danger,
              },
            )
          },
        })
        diag(
          "info",
          `unattended mode — policy: ${policy.sources.join(" + ")}; refusals exit ${ExitCode.PermissionDenied}, log: ${log}`,
          {
            sources: policy.sources,
            log,
          },
        )
      }

      const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const { Server } = await import("@/server/server")
        const request = new Request(input, init)
        const headers = new Headers(request.headers)
        const auth = ServerAuth.header()
        if (auth) headers.set("Authorization", auth)
        return Server.Default().app.fetch(new Request(request, { headers }))
      }) as typeof globalThis.fetch
      const sdk = createSenteClient({
        baseUrl: "http://opencode.internal",
        fetch: fetchFn,
        directory,
      })
      await execute(sdk)
      if (unattended) {
        const refused = Unattended.denials()
        if (refused.length) {
          diag(
            "warn",
            `unattended: ${refused.length} action(s) refused by policy — see the log above; exiting ${ExitCode.PermissionDenied}`,
            {
              refused: refused.map((d) => ({ permission: d.permission, pattern: d.pattern, reason: d.reason })),
            },
          )
          if (!process.exitCode) process.exitCode = ExitCode.PermissionDenied
        }
        Unattended.deactivate()
      }
    })
  }),
})

type MiniCommandInput = {
  directory?: string
  attach?: string
  password?: string
  username?: string
  continue?: boolean
  session?: string
  fork?: boolean
  model?: string
  agent?: string
  prompt?: string
  replay?: boolean
  replayLimit?: number
  demo?: boolean
}

export async function runMini(input: MiniCommandInput) {
  if (!RunCommand.handler) throw new Error("Mini command handler is unavailable")
  await RunCommand.handler({
    $0: "sente",
    _: ["mini"],
    message: input.prompt ? [input.prompt] : [],
    command: undefined,
    goal: undefined,
    persistent: undefined,
    "persistent-resume": undefined,
    persistentResume: undefined,
    "persistent-status": undefined,
    persistentStatus: undefined,
    "persistent-for": undefined,
    persistentFor: undefined,
    "persistent-every": undefined,
    persistentEvery: undefined,
    "goal-budget": undefined,
    goalBudget: undefined,
    "goal-max-rounds": undefined,
    goalMaxRounds: undefined,
    continue: input.continue,
    session: input.session,
    fork: input.fork,
    share: undefined,
    model: input.model,
    agent: input.agent,
    format: "default",
    file: undefined,
    title: undefined,
    attach: input.attach,
    password: input.password,
    username: input.username,
    dir: input.directory,
    port: undefined,
    variant: undefined,
    thinking: undefined,
    mini: true,
    interactive: false,
    replay: input.replay ?? true,
    "replay-limit": input.replayLimit,
    replayLimit: input.replayLimit,
    auto: false,
    unattended: false,
    "unattended-policy": undefined,
    unattendedPolicy: undefined,
    yolo: false,
    "dangerously-skip-permissions": false,
    dangerouslySkipPermissions: false,
    demo: input.demo ?? false,
  })
}
