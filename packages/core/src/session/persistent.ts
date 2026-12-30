export * as PersistentCommand from "./persistent"

export const DESCRIPTION = "∞ 途中の指示を取り込み、完了まで続ける / Persistent mode [status|pause|resume|clear]"
export const DEFAULT_BUDGET_USD = 3
export const DEFAULT_MAX_ROUNDS = 20
export const MAX_ROUNDS_CEILING = 200
export const MAX_OBJECTIVE = 4_000
export const DAY = 24 * 60 * 60_000
const MIN_INTERVAL = 10_000

export type State = {
  deadline: number
  interval?: number
  wakeAt?: number
  reviewing?: boolean
  next?: string
  runID?: string
  /** Subtrees already working for another request when this run began. */
  otherTasks?: string[]
}

export function read(raw: unknown): State | undefined {
  if (raw === undefined) return undefined
  if (!raw || typeof raw !== "object") return { deadline: 0 }
  const value = raw as Partial<State>
  const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n)
  return {
    // A malformed deadline must never grant more time.
    deadline: finite(value.deadline) && value.deadline <= 8.64e15 ? value.deadline : 0,
    interval:
      finite(value.interval) && value.interval >= MIN_INTERVAL && value.interval < DAY ? value.interval : undefined,
    wakeAt: finite(value.wakeAt) ? value.wakeAt : undefined,
    ...(value.reviewing === true ? { reviewing: true } : {}),
    next: typeof value.next === "string" ? value.next : undefined,
    runID: typeof value.runID === "string" ? value.runID : undefined,
    ...(Array.isArray(value.otherTasks)
      ? { otherTasks: value.otherTasks.filter((id): id is string => typeof id === "string") }
      : {}),
  }
}

/** Full-width digits, period and dollar sign, as typed with a Japanese IME, read as ASCII. */
export function halfWidth(text: string) {
  return text.replace(/[０-９．＄]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0xfee0))
}

export function rounds(value: string | undefined) {
  if (value === undefined) return undefined
  const text = halfWidth(value.trim()).replace(/回$/, "")
  if (!/^\d+$/.test(text)) return undefined
  const parsed = Number(text)
  if (parsed < 1) return undefined
  return Math.min(parsed, MAX_ROUNDS_CEILING)
}

/**
 * A USD amount: `3`, `0.5`, `.5`, `$3`, `3ドル`, `3usd`, full-width `５` or `０．５`.
 * Other currencies are not converted: `3円` is rejected, not read as $3.
 */
export function dollars(value: string | undefined) {
  if (value === undefined) return undefined
  const text = halfWidth(value.trim())
    .toLowerCase()
    .replace(/^\$/, "")
    .replace(/\s*(?:ドル|usd|dollars?)$/, "")
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(text)) return undefined
  const parsed = Number(text)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
}

type Language = "ja" | "en"

export type Limits = { budget?: number; maxRounds?: number; duration?: number; interval?: number }

export function defaults(env: Record<string, string | undefined>) {
  return {
    budget: dollars(env.SENTE_GOAL_BUDGET_USD) ?? DEFAULT_BUDGET_USD,
    maxRounds: rounds(env.SENTE_GOAL_MAX_ROUNDS) ?? DEFAULT_MAX_ROUNDS,
  }
}

/** Expose the server's actual defaults to attached clients as valid command
 * arguments. A caller's own explicit flags still take precedence on submit. */
export function template(env: Record<string, string | undefined>) {
  const { budget, maxRounds } = defaults(env)
  return `--budget ${budget} --max-rounds ${maxRounds} $ARGUMENTS`
}

export function atCeiling(goal: { rounds: number }) {
  return goal.rounds >= MAX_ROUNDS_CEILING
}

// Compare at 12 significant digits so binary sums such as 0.1 + 0.2 count as
// reaching 0.3. Keep the original sub-cent amounts in the usage records.
export function budgetDelta(spent: number, budget: number) {
  return Number(spent.toPrecision(12)) - Number(budget.toPrecision(12))
}

export function ceilingReason(lang: Language) {
  return lang === "ja"
    ? `自動継続は累計${MAX_ROUNDS_CEILING}回までです。成果を確認し、必要なら /persistent clear で解除して新しく依頼してください。`
    : `This task reached the ${MAX_ROUNDS_CEILING}-round ceiling. Review the result. Use /persistent clear before starting a new task.`
}

/** Only the user can increase a limit. Give callers the flags, never suggested
 * spending amounts that a single keystroke could accept by mistake. */
export function requiredLimits(
  goal: { persistent?: State; budget: number; spent: number; maxRounds: number; rounds: number },
  now = Date.now(),
) {
  const mode = goal.persistent
  if (!mode) return []
  return [
    ...(budgetDelta(goal.spent, goal.budget) >= 0 ? ["--budget"] : []),
    ...(goal.rounds >= goal.maxRounds ? ["--max-rounds"] : []),
    ...(now + (mode.interval ?? 0) >= mode.deadline ? ["--for"] : []),
  ]
}

export type Command =
  | { type: "show" }
  | { type: "pause" }
  | { type: "clear" }
  | { type: "invalid"; reason: string }
  | ({ type: "set"; objective: string } & Limits)
  | ({ type: "resume" } & Limits)

export function usage(lang: Language) {
  return lang === "ja"
    ? "/persistent [--for 2h] [--budget 3] [--max-rounds 20] [--every 5m] 依頼内容\n/persistent status · pause · resume · clear"
    : "/persistent [--for 2h] [--budget 3] [--max-rounds 20] [--every 5m] task\n/persistent status · pause · resume · clear"
}

function duration(value: string) {
  const match = /^(\d+)(s|m|h|秒|分|時間)$/i.exec(halfWidth(value))
  if (!match) return undefined
  const factor = /^(h|時間)$/i.test(match[2]) ? 3600 : /^(m|分)$/i.test(match[2]) ? 60 : 1
  const ms = Number(match[1]) * factor * 1000
  return ms >= 1000 && ms <= DAY ? ms : undefined
}

/** Only an unambiguous, standalone stop request interrupts an active task. */
export function pauseRequested(input: string) {
  return /^(?:stop|pause|cancel|やめて|止めて|ストップ|停止|一時停止|中断|中止)(?:[!！.。]+)?$/i.test(input.trim())
}

// Only leading flags are controls. Everything after "--" is literal, including
// text from the CLI, pasted prompts and a task named "pause" or "clear".
export function parse(text: string, lang: Language): Command {
  const ja = lang === "ja"
  let rest = text.trim()
  const control = rest.toLowerCase()
  if (["", "status", "状態", "help", "--help"].includes(control)) return { type: "show" }
  if (control === "off" || pauseRequested(control)) return { type: "pause" }
  if (["clear", "解除"].includes(control)) return { type: "clear" }
  const resume = /^(?:resume|再開)(?:\s+|$)/i.exec(rest)
  if (resume) rest = rest.slice(resume[0].length)
  const invalid = (reason: string): Command => ({ type: "invalid", reason })
  const options: Limits = {}
  const seen = new Set<string>()
  let literal = false
  while (rest.startsWith("--")) {
    if (/^--(?:\s|$)/.test(rest)) {
      rest = rest.slice(2).trim()
      literal = true
      break
    }
    const flag = /^--(budget|max-rounds|for|every)(?:=|\s+)(\S+)(?:\s+|$)/.exec(rest)
    if (!flag || seen.has(flag[1])) return invalid(usage(lang))
    seen.add(flag[1])
    const value = flag[2]
    if (flag[1] === "budget") {
      options.budget = dollars(value)
      if (!options.budget)
        return invalid(ja ? "--budget は正のドル額で指定してください。" : "--budget needs a positive USD amount.")
    }
    if (flag[1] === "max-rounds") {
      options.maxRounds = rounds(value)
      if (!options.maxRounds || Number(halfWidth(value).replace(/回$/, "")) > MAX_ROUNDS_CEILING)
        return invalid(ja ? "--max-rounds は1〜200の整数です。" : "--max-rounds must be an integer from 1 to 200.")
    }
    if (flag[1] === "for") {
      options.duration = duration(value)
      if (!options.duration)
        return invalid(ja ? "--for は1秒〜24時間です。例 30m、2h" : "--for must be 1s to 24h, e.g. 30m or 2h.")
    }
    if (flag[1] === "every") {
      options.interval = duration(value)
      if (!options.interval || options.interval < MIN_INTERVAL)
        return invalid(ja ? "--every は10秒以上です。例 30s、5m" : "--every must be at least 10s, e.g. 30s or 5m.")
    }
    rest = rest.slice(flag[0].length)
  }
  if (options.interval && options.interval >= (options.duration ?? DAY))
    return invalid(ja ? "確認間隔は期限より短くしてください。" : "--every must be shorter than --for.")
  if (resume) return rest ? invalid(usage(lang)) : { type: "resume", ...options }
  if (
    !rest ||
    (!literal &&
      (/^(on|pause|stop|off|clear|status|resume|停止|中断|一時停止|解除|再開)(?:\s+--|$)/i.test(rest) ||
        pauseRequested(rest)))
  )
    return invalid(usage(lang))
  if (rest.length > MAX_OBJECTIVE)
    return invalid(ja ? `依頼は${MAX_OBJECTIVE}文字までです。` : `Tasks are limited to ${MAX_OBJECTIVE} characters.`)
  return { type: "set", objective: rest, ...options }
}
