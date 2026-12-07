import { ProviderQuota } from "@/provider/quota"

/**
 * Exit code contract for the sente CLI.
 *
 * Modeled on the agent-first CLI convention: a caller (CI script, another
 * agent, a shell pipeline) can branch on the exit code alone without parsing
 * human-readable output. Keep this list append-only — a code that once meant
 * "auth failed" must never be reused for something else.
 *
 * The `default` (human) format prints the same information to stderr; the
 * numeric contract is what makes `--format json` usable unattended.
 */
export const ExitCode = {
  /** The prompt completed and the session went idle without error. */
  Success: 0,
  /** Usage error: bad flags, missing message, unknown agent, unreadable file. */
  User: 1,
  /** Could not reach the server or provider. Retrying later may succeed. */
  Network: 2,
  /** Credentials are missing, expired, or rejected. Retrying will not help. */
  Auth: 3,
  /** Anything else: internal defect, unexpected provider failure. */
  Other: 4,
  /** The request was well-formed but the target state changed (write conflict). */
  Conflict: 5,
  /**
   * The provider refused with 402: a per-key usage cap (minute/hour/day/month)
   * or an empty balance. Retrying before the window resets only burns another
   * rejected request, so supervisors must not restart on this. The session is
   * intact; `te resume` continues it once the window has reset.
   */
  Quota: 6,
  /**
   * An unattended run (`--unattended`) refused at least one action that its
   * policy does not allow. The rest of the run may have completed; the refused
   * steps are on stderr and in the unattended audit log. Retrying without a
   * policy change will be refused again.
   *
   * Was 6 in the build of 2026-09-29 15:14 UTC (#21); moved to 7 because the
   * te launcher already treats 6 as Quota (teai 402) and nothing consumed the
   * unattended code yet.
   */
  PermissionDenied: 7,
  /**
  /**
   * `sente run --goal` ended without the reviewer agreeing the condition is met:
   * stopped at its budget or round limit, blocked, repeating, or interrupted. The
   * reason is printed (and emitted as a `goal` event with --format json).
   */
  GoalUnmet: 8,
  /**
   * `sente run --attach` ended while background shell commands its own turn started had not finished:
   * in a session it created it stopped them (interrupting that session); in one it joined (-s/-c) they
   * keep running on the server until they end or reach the background time limit. Either way the
   * answer may describe work that is not done. Restarting would only run it twice.
   *
   * 9, not 8: 8 is GoalUnmet (the /goal work, #75).
   */
  Unfinished: 9,
  /**
   * The TUI asks to be relaunched with --resume (after a compaction).
   *
   * Deliberately outside 0-5 and matches `SENTE_RESTART_EXIT_CODE` in the
   * launcher (te-install.sh), which is the only thing that consumes it. A
   * supervisor must treat this as "restart once, with --resume", never as a
   * plain failure — and must cap the number of restarts.
   */
  Restart: 75,
} as const

export type ExitCode = (typeof ExitCode)[keyof typeof ExitCode]

/**
 * Whether a supervisor (launchd, cron, CI, a shell loop) should start sente
 * again after this exit code.
 *
 * The dangerous case is `KeepAlive=true`: launchd restarts on *any* exit, so a
 * permanent failure (bad flags, expired credentials) becomes an infinite loop.
 * This is not hypothetical — it burned ~4.3M credits in 3 days once. Every
 * supervisor must consult this before restarting.
 */
export function shouldRestart(code: number): boolean {
  // Restart only means "resume the same session" — bounded, and only the
  // launcher's watchdog should act on it.
  if (code === ExitCode.Restart) return true
  // Transient: waiting may fix it, but the caller still owes a retry cap.
  if (code === ExitCode.Network || code === ExitCode.Other) return true
  // Permanent: restarting changes nothing.
  return false
}

/**
 * Map a thrown/returned error onto the exit code contract.
 *
 * Ordering matters: auth errors are frequently subclasses of provider errors,
 * so the auth check runs first. Anything unrecognised stays `Other` — we never
 * guess `Success`.
 */
export function exitCodeForError(error: unknown): ExitCode {
  const name = errorName(error)
  if (!name) return ExitCode.Other

  if (name === "ProviderAuthError" || name === "AccountTransportError" || name === "ConfigRemoteAuthError") {
    return ExitCode.Auth
  }
  if (name === "AccountServiceError") return ExitCode.Network
  if (name === "MCPFailed") return ExitCode.Network
  if (name === "MessageAbortedError") return ExitCode.User
  if (name === "ContextOverflowError" || name === "MessageOutputLengthError" || name === "ContentFilterError") {
    return ExitCode.User
  }
  if (name === "APIError") {
    if (statusCode(error) !== 402) return ExitCode.Network
    // 402 without a quota/balance reading is teai's keyless demo reply: a login problem, not a limit.
    const data = (error as { data?: { responseBody?: unknown; message?: unknown } }).data
    return ProviderQuota.detect({
      statusCode: 402,
      responseBody: typeof data?.responseBody === "string" ? data.responseBody : undefined,
      message: typeof data?.message === "string" ? data.message : undefined,
    })
      ? ExitCode.Quota
      : ExitCode.Auth
  }
  if (name === "ProviderModelNotFoundError" || name === "ProviderInitError") return ExitCode.User
  if (name === "ConfigJsonError" || name === "ConfigInvalidError" || name === "ConfigDirectoryTypoError") {
    return ExitCode.User
  }
  return ExitCode.Other
}

/**
 * A diagnostic record emitted on stderr under `--format json`.
 *
 * stdout stays a pure event stream; stderr stays a pure diagnostic stream, so a
 * consumer never has to scrape ANSI-styled prose to find out that an agent name
 * was ignored or a permission was auto-rejected.
 */
export type Diagnostic = {
  type: "diagnostic"
  level: "warn" | "info"
  timestamp: number
  sessionID?: string
  message: string
} & Record<string, unknown>

/**
 * Build the diagnostic record. Kept pure (timestamp injected) so the shape is
 * testable without capturing stderr.
 */
export function diagnostic(
  level: "warn" | "info",
  message: string,
  input: { sessionID?: string; timestamp?: number; data?: Record<string, unknown> } = {},
): Diagnostic {
  const { sessionID, timestamp = Date.now(), data } = input
  return {
    type: "diagnostic",
    level,
    timestamp,
    ...(sessionID === undefined ? {} : { sessionID }),
    message,
    ...data,
  }
}

function statusCode(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined
  const data = (error as Record<string, unknown>).data
  if (typeof data !== "object" || data === null) return undefined
  const code = (data as Record<string, unknown>).statusCode
  return typeof code === "number" ? code : undefined
}

function errorName(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined
  const record = error as Record<string, unknown>
  if (typeof record.name === "string") return record.name
  if (typeof record._tag === "string") return record._tag
  return undefined
}
