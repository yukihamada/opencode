export * as SessionGoalRunner from "./goal-runner"

import type { Database } from "@sente-ai/core/database/database"
import type { BackgroundJob } from "@/background/job"
import type { SessionV1 } from "@sente-ai/core/v1/session"
import { ProviderV2 } from "@sente-ai/core/provider"
import { ModelV2 } from "@sente-ai/core/model"
import { MessageTable, SessionTable } from "@sente-ai/core/session/sql"
import { PersistentCommand } from "@sente-ai/core/session/persistent"
import { EffectFlock } from "@sente-ai/core/util/effect-flock"
import { NamedError } from "@sente-ai/core/util/error"
import { LLMEvent, Usage } from "@sente-ai/llm"
import { Cause, Effect, Exit, Latch, Option, Scope } from "effect"
import * as Stream from "effect/Stream"
import { eq, sql } from "drizzle-orm"
import type { Agent } from "../agent/agent"
import type { Config } from "@/config/config"
import { Provider } from "@/provider/provider"
import { ProviderQuota } from "@/provider/quota"
import { SessionGoal } from "./goal"
import { Persistent } from "./persistent"
import { SessionEscalation } from "./escalation"
import type { LLM } from "./llm"
import { MessageID, PartID, SessionID } from "./schema"
import { Session } from "./session"
import type { Todo } from "./todo"
import type { Image } from "@/image/image"

/**
 * Drives `/goal` for the run loop in prompt.ts: reviews a finished turn, adds the next
 * one, holds the goal's budget between steps, and makes sure no goal is left "running"
 * with nothing behind it. prompt.ts only calls the hooks below; the goal's rules are in
 * goal.ts.
 */

type Lang = "ja" | "en"
type ModelRef = { providerID: ProviderV2.ID; modelID: ModelV2.ID }

export type CommandInput = {
  messageID?: MessageID
  sessionID: SessionID
  agent?: string
  model?: string
  arguments: string
  command: string
  variant?: string
  noReply?: boolean
  parts?: ReadonlyArray<{ type: "file"; mime: string; url: string; filename?: string; id?: PartID }>
}

export type PromptCall = {
  sessionID: SessionID
  messageID?: MessageID
  model: ModelRef
  agent?: string
  variant?: string
  noReply?: boolean
  parts: ReadonlyArray<Record<string, unknown> & { type: string }>
}

export type Deps = {
  sessions: Session.Interface
  llm: LLM.Interface
  agents: Agent.Interface
  provider: Provider.Interface
  config: Config.Interface
  todo: Todo.Interface
  background: BackgroundJob.Interface
  db: Database.Interface["db"]
  scope: Scope.Scope
  toast: (message: string, variant?: "info" | "success" | "warning" | "error") => Effect.Effect<void>
  /** Whether the session's loop is running right now. */
  isBusy: (sessionID: SessionID) => Effect.Effect<boolean>
  /** Stops the session's running loop (and its background jobs). */
  cancelRun: (sessionID: SessionID, since?: number) => Effect.Effect<void>
  prompt: (input: PromptCall) => Effect.Effect<SessionV1.WithParts, Image.Error>
  currentModel: (sessionID: SessionID) => Effect.Effect<ModelRef>
  lastAssistant: (sessionID: SessionID) => Effect.Effect<SessionV1.WithParts>
  defaultAgent: () => Effect.Effect<string>
  executed: (input: CommandInput, messageID: MessageID) => Effect.Effect<void>
}

/** Spend shown under the prompt is written at most this often while a turn runs. */
const SPEND_WRITE_MS = 3_000

/**
 * Reads a review's streamed answer and what it cost. A request that fails part way still
 * reports the cost of the steps it finished (they are billed), with the failure; an
 * interrupt is passed on.
 */
export function readReview<E, R>(
  events: Stream.Stream<LLMEvent, E, R>,
  cost: (event: { usage?: Usage; providerMetadata?: unknown }) => number,
): Effect.Effect<{ text: string; cost: number; error?: Cause.Cause<E> }, never, R> {
  const acc = { text: "", cost: 0, steps: 0, finish: 0 }
  const used = () => (acc.steps > 0 ? acc.cost : acc.finish)
  return events.pipe(
    Stream.runForEach((event) =>
      Effect.sync(() => {
        if (LLMEvent.is.textDelta(event)) acc.text += event.text
        if (LLMEvent.is.stepFinish(event)) {
          acc.steps++
          acc.cost += cost(event)
        }
        if (LLMEvent.is.finish(event)) acc.finish = cost(event)
      }),
    ),
    Effect.map(() => ({ text: acc.text, cost: used() })),
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.succeed({ text: acc.text, cost: used(), error: cause }),
    ),
  )
}

export const make = Effect.fn("SessionGoalRunner.make")(function* (deps: Deps) {
  const sessions = deps.sessions
  const flock = yield* EffectFlock.Service
  /*
   * In-memory state of this runner. All of it is per runner (no module state) and all of it
   * is empty again once a goal has ended and its runs have finished:
   *
   * - liveGoals: roots with an active goal. Added when a goal starts (command, or a run of a
   *   root that has one); removed when the goal settles, is cleared, or is found inactive.
   *   Sessions whose root is not here skip every goal check.
   * - runGoal: root -> the goal its current run works for (set when a root run starts with an
   *   active goal; removed when that run ends).
   * - rootOfRun: each running subagent -> its root and the goal its run started under (the
   *   root's active goal, or the goal of the root run that launched it). Added at the
   *   subagent's run start (only while some goal exists); removed when that run ends.
   * - stoppedRoots: roots stopped at their budget -> that goal's id and start time. Subagent
   *   runs that started under that goal stop at their next step (a backstop for runs stopTree
   *   could not interrupt). Runs started for later, ordinary requests are never touched.
   *   Kept while the root's goal run or any subagent run of that goal is still going; removed
   *   by the last of them to end, when the user sends the root a new message, or when a new
   *   goal starts.
   * - budgetStopped: roots whose goal a subagent stopped while the root was running; the root
   *   writes the closing line at its next step or when its run ends. A root that is idle gets
   *   the line at once and never enters this set. Removed when the line is written, the goal
   *   settles, or a new goal starts.
   * - userCancelled: sessions the user is interrupting; lives only while the cancel runs, so
   *   the end-of-run hook can say "interrupted by the user".
   * - spendWritten: when the spend label was last written; removed when the goal settles.
   */
  let customNoticed = false
  const userCancelled = new Set<string>()
  const budgetStopped = new Set<string>()
  const stoppedRoots = new Map<string, { goal: string; since: number }>()
  const liveGoals = new Set<string>()
  const runGoal = new Map<string, string>()
  const rootOfRun = new Map<string, { root: string; goal?: string; settled?: boolean }>()
  const spendWritten = new Map<string, number>()
  // A paced check sleeps inside the existing run. Incoming messages wake it
  // after admission, even if they arrive before the wait actually begins.
  const resting = new Map<string, Latch.Latch>()
  const wake = (id: SessionID) => resting.get(id)?.open ?? Effect.void

  /** Sizes of the in-memory state, for tests that check nothing is left behind. */
  const snapshot = () => ({
    userCancelled: userCancelled.size,
    budgetStopped: budgetStopped.size,
    stoppedRoots: stoppedRoots.size,
    liveGoals: liveGoals.size,
    runGoal: runGoal.size,
    rootOfRun: rootOfRun.size,
    spendWritten: spendWritten.size,
  })

  const lang = () => ProviderQuota.language()
  const runKey = (goal: SessionGoal.State) => goal.persistent?.runID ?? goal.id
  const readGoal = (sessionID: SessionID) =>
    sessions.get(sessionID).pipe(
      Effect.map((info) => SessionGoal.read(info.metadata)),
      Effect.orElseSucceed(() => undefined),
    )

  // The normal case only needs message rows. At the initial snapshot no
  // pre-existing task has been claimed by this request yet.
  const tree = (sessionID: SessionID, excluded?: string[], since = Number.MAX_SAFE_INTEGER) =>
    excluded?.length
      ? Persistent.scopedTree(sessionID, excluded, since)
      : sql`WITH RECURSIVE tree(id, since) AS (
            SELECT ${sessionID}, 0
            UNION ALL SELECT ${SessionTable.id}, 0 FROM ${SessionTable} JOIN tree ON ${SessionTable.parent_id} = tree.id
          )`

  // Snapshot only jobs already running below this root. Idle sessions
  // reused via task_id are still part of the measured cost delta.
  const otherTasks = Effect.fn("SessionGoalRunner.otherTasks")(function* (sessionID: SessionID) {
    const ids = (yield* deps.background.list())
      .filter((job) => job.type === "task" && job.status === "running")
      .map((job) => job.metadata?.sessionId ?? job.id)
      .filter((id): id is string => typeof id === "string" && id !== sessionID)
    if (!ids.length) return undefined
    const rows = yield* deps.db
      .all<{ id: string }>(
        sql`${tree(sessionID)}
            SELECT id FROM tree WHERE id IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`,
      )
      .pipe(Effect.orDie)
    return rows.length ? rows.map((row) => row.id) : undefined
  })

  const treeCost = Effect.fn("SessionGoalRunner.treeCost")(function* (
    sessionID: SessionID,
    excluded?: string[],
    since?: number,
  ) {
    const rows = yield* deps.db
      .all<{ cost: number | null }>(
        sql`${tree(sessionID, excluded, since)}
            SELECT COALESCE(SUM(json_extract(${MessageTable.data}, '$.cost')), 0) AS cost
            FROM ${MessageTable} JOIN tree ON ${MessageTable.session_id} = tree.id
            WHERE ${MessageTable.time_created} >= tree.since
              AND json_extract(${MessageTable.data}, '$.role') = 'assistant'
              AND COALESCE(json_extract(${MessageTable.data}, '$.agent'), '') NOT IN (${sql.join(
                [...SessionEscalation.AUXILIARY_AGENTS].map((name) => sql`${name}`),
                sql`, `,
              )})`,
      )
      .pipe(Effect.orDie)
    return Number(rows[0]?.cost ?? 0)
  })

  // Sessions below `sessionID` created at or after `since` (the goal's start).
  const descendants = Effect.fn("SessionGoalRunner.descendants")(function* (
    sessionID: SessionID,
    since: number,
    excluded?: string[],
  ) {
    const rows = yield* deps.db
      .all<{ id: string }>(
        sql`${tree(sessionID, excluded, since)}
            SELECT tree.id AS id FROM tree JOIN ${SessionTable} ON ${SessionTable.id} = tree.id
            WHERE tree.id != ${sessionID} AND (${SessionTable.time_created} >= ${since} OR tree.since > 0)`,
      )
      .pipe(Effect.orDie)
    return rows.map((row) => SessionID.make(row.id))
  })

  // A goal stopped at its budget stops what it started: subagent sessions created since the
  // goal began (parallel and background) and background jobs started since then. Work that
  // was already running before the goal, or another session the user opened, is left alone.
  // `keep` is the session asking (and its ancestors), which stop on their own.
  const stopTree = Effect.fn("SessionGoalRunner.stopTree")(function* (
    root: SessionID,
    goal: SessionGoal.State,
    keep: ReadonlySet<string>,
  ) {
    const since = SessionGoal.startedAt(goal)
    stoppedRoots.set(root, { goal: runKey(goal), since })
    const below = yield* descendants(root, since, goal.persistent?.otherTasks)
    const ids = new Set<string>([root, ...below])
    yield* Effect.forEach(
      below.filter((id) => !keep.has(id)),
      (id) => deps.cancelRun(id).pipe(Effect.ignore),
      { concurrency: "unbounded", discard: true },
    )
    const jobs = yield* deps.background.list()
    yield* Effect.forEach(
      jobs.filter(
        (job) =>
          job.status === "running" &&
          job.started_at >= since &&
          !keep.has(job.id) &&
          (ids.has(String(job.metadata?.parentSessionId)) || ids.has(String(job.metadata?.sessionId))),
      ),
      (job) => deps.background.cancel(job.id).pipe(Effect.ignore),
      { concurrency: "unbounded", discard: true },
    )
  })

  // Drop a root's budget backstop once nothing of that goal is still running: neither the
  // root's goal run (which may still launch a subagent, e.g. a parallel task call in the step
  // that hit the budget) nor any subagent run that started under the goal. Background
  // subagents count through their session runs, so the last one to end releases it.
  const releaseStopped = (root: string) => {
    const stopped = stoppedRoots.get(root)
    if (!stopped) return
    if (runGoal.get(root) === stopped.goal) return
    if ([...rootOfRun.values()].some((run) => run.root === root && run.goal === stopped.goal)) return
    stoppedRoots.delete(root)
  }

  // USD the goal has used: turn cost of the session tree since the goal started, plus reviews.
  const spentOf = Effect.fn("SessionGoalRunner.spentOf")(function* (sessionID: SessionID, goal: SessionGoal.State) {
    const cost = yield* treeCost(sessionID, goal.persistent?.otherTasks, SessionGoal.startedAt(goal))
    return Math.max(0, cost - goal.baseCost) + goal.judgeCost
  })

  // The session metadata semaphore is process-local. Compare and publish
  // together under a short per-session lock, including across CLI processes.
  // Never hold it while prompting, waiting for tools or cancelling a run.
  const writeGoal = (
    sessionID: SessionID,
    expected: SessionGoal.State | undefined,
    next: SessionGoal.State | undefined,
  ) =>
    Effect.gen(function* () {
      const info = yield* sessions.get(sessionID)
      const current = SessionGoal.read(info.metadata)
      if (current?.status !== expected?.status || (expected && !SessionGoal.sameRun(current, expected))) return false
      yield* sessions.setMetadata({ sessionID, metadata: SessionGoal.withGoal(info.metadata, next) })
      return true
    }).pipe(flock.withLock(`session-goal:${sessionID}`), Effect.orDie)

  const replace = (sessionID: SessionID, expected: SessionGoal.State, next: SessionGoal.State) =>
    expected.status === "active" ? writeGoal(sessionID, expected, next) : Effect.succeed(false)

  // New input supersedes the last review's advice. A manual pause keeps
  // that checkpoint so resuming without a correction can still use it.
  const steered = (goal: SessionGoal.State): SessionGoal.State =>
    goal.persistent
      ? {
          ...goal,
          reason: undefined,
          repeats: 0,
          persistent: { ...goal.persistent, wakeAt: undefined, next: undefined },
        }
      : goal

  // The visible line a settled goal leaves on the last assistant message. The model never
  // sees it again (toModelMessages drops it).
  const note = Effect.fn("SessionGoalRunner.note")(function* (sessionID: SessionID, goal: SessionGoal.State) {
    const last = yield* sessions
      .findMessage(sessionID, (message) => message.info.role === "assistant")
      .pipe(Effect.orElseSucceed(() => Option.none<SessionV1.WithParts>()))
    if (Option.isNone(last)) return
    yield* sessions.updatePart({
      id: PartID.ascending(),
      messageID: last.value.info.id,
      sessionID,
      type: "text",
      text: SessionGoal.settledNote(goal),
      metadata: SessionGoal.settledMetadata(goal),
      time: { start: Date.now(), end: Date.now() },
    })
  })

  // End an active goal: record why and what it cost. `latest` carries review costs not
  // written yet and must be the same goal.
  const settle = Effect.fn("SessionGoalRunner.settle")(function* (
    sessionID: SessionID,
    end: {
      status: "paused" | "complete"
      reason: string
      note?: boolean
      budget?: boolean
      deadline?: boolean
      refused?: boolean
    },
    latest?: SessionGoal.State,
  ) {
    const goal = yield* readGoal(sessionID)
    if (goal?.status !== "active" || (latest && !SessionGoal.sameRun(goal, latest))) return false
    const base = latest ?? goal
    const { waitingSince: _, stoppedBy: __, ...rest } = base
    const now = Date.now()
    const next: SessionGoal.State = {
      ...rest,
      ...(end.budget ? { stoppedBy: "budget" as const } : {}),
      ...(end.deadline ? { stoppedBy: "deadline" as const } : {}),
      ...(end.refused ? { stoppedBy: "refused" as const } : {}),
      ...(base.persistent
        ? {
            persistent: {
              ...base.persistent,
              wakeAt: undefined,
              reviewing: undefined,
              next: end.status === "complete" || end.refused ? undefined : base.persistent.next,
            },
          }
        : {}),
      endedAt: now,
      status: end.status,
      reason: end.reason,
      spent: yield* spentOf(sessionID, base),
      updatedAt: Date.now(),
    }
    if (!(yield* replace(sessionID, goal, next))) return false
    spendWritten.delete(sessionID)
    liveGoals.delete(sessionID)
    // The pending-line marker belongs to the goal that just ended; never let it stop a later run.
    if (end.note !== false) {
      budgetStopped.delete(sessionID)
      yield* note(sessionID, next)
    }
    yield* Effect.logInfo("goal settled", { "session.id": sessionID, status: end.status, reason: end.reason })
    return true
  })

  // The deadline also covers an in-flight provider request, a permission
  // prompt, a slow tool, an interval wait and the final review. Scope the
  // timer to this run so it cannot abort a later, unrelated conversation.
  const timed = Effect.fn("SessionGoalRunner.timed")(function* (
    sessionID: SessionID,
    work: Effect.Effect<SessionV1.WithParts>,
  ) {
    if (!liveGoals.has(sessionID)) return yield* work
    const goal = yield* readGoal(sessionID)
    if (!goal?.persistent || goal.status !== "active") return yield* work
    const remaining = goal.persistent.deadline - Date.now()
    const result =
      remaining > 0 ? yield* work.pipe(Effect.timeoutOption(remaining)) : Option.none<SessionV1.WithParts>()
    if (Option.isSome(result)) return result.value
    const latest = yield* readGoal(sessionID)
    if (latest?.status === "active" && SessionGoal.sameRun(latest, goal)) {
      const reason = Persistent.deadlineReason(lang(), latest.persistent)
      if (yield* settle(sessionID, { status: "paused", reason, deadline: true }, latest))
        yield* stopTree(sessionID, latest, new Set([sessionID]))
    }
    return yield* deps.lastAssistant(sessionID)
  })

  // The reviewer: the hidden `goal` agent's own model when configured, else the small model.
  // Never the conversation's model by default.
  const judgeModel = Effect.fn("SessionGoalRunner.judgeModel")(function* (providerID: ProviderV2.ID) {
    const ag = yield* deps.agents.get("goal")
    if (!ag) return undefined
    if (ag.model)
      return yield* deps.provider
        .getModel(ag.model.providerID, ag.model.modelID)
        .pipe(Effect.orElseSucceed(() => undefined))
    return yield* deps.provider.getSmallModel(providerID)
  })

  const noJudgeModel = Effect.fn("SessionGoalRunner.noJudgeModel")(function* (language: Lang) {
    const configured = (yield* deps.config.get()).small_model
    const which = configured
      ? language === "ja"
        ? `設定の small_model「${configured}」が使えません。`
        : `The configured small_model "${configured}" is not available.`
      : language === "ja"
        ? "完了判定に使う小型モデルが設定されていません。"
        : "No small model is configured for the goal reviewer."
    return language === "ja"
      ? `${which}使えるモデルを small_model か agent.goal.model に指定してください（会話のモデルで黙って判定はしません）。`
      : `${which} Set an available model as small_model or agent.goal.model (the conversation's model is not used silently).`
  })

  // Ask the reviewer whether the goal is met. At most two requests: no transport retries,
  // and one more try only when the first gives no usable verdict.
  const judge = Effect.fn("SessionGoalRunner.judge")(function* (input: {
    goal: SessionGoal.State
    sessionID: SessionID
    user: SessionV1.User
    messages: SessionV1.WithParts[]
  }) {
    const ag = yield* deps.agents.get("goal")
    const mdl = yield* judgeModel(input.user.model.providerID)
    if (!ag || !mdl) return { verdict: undefined, cost: 0, missing: true }
    const todos = input.goal.persistent ? [] : yield* deps.todo.get(input.sessionID)
    const transcript = SessionGoal.transcript(input.messages, input.goal, todos)
    const missing = input.goal.persistent
      ? (yield* Persistent.steering(deps.db, input.sessionID, input.goal.id))
          .filter((part) => !transcript.includes(part.text))
          .map((part) => `[earlier user message] ${part.text}`)
      : []
    const work = [...missing, transcript].join("\n\n")
    const ask = (retry: boolean) =>
      readReview(
        deps.llm.stream({
          agent: ag,
          user: input.user,
          system: [],
          small: true,
          tools: {},
          model: mdl,
          sessionID: input.sessionID,
          retries: 0,
          messages: [
            {
              role: "user",
              content: retry
                ? SessionGoal.judgeRetryPrompt(input.goal, work)
                : SessionGoal.judgePrompt(input.goal, work),
            },
          ],
        }),
        (event) =>
          Session.getUsage({
            model: mdl,
            usage: event.usage ?? new Usage({}),
            metadata: event.providerMetadata as Parameters<typeof Session.getUsage>[0]["metadata"],
          }).cost,
      ).pipe(
        Effect.tap((read) =>
          read.error
            ? Effect.logWarning("goal review failed", {
                "session.id": input.sessionID,
                cause: Cause.pretty(read.error),
              })
            : Effect.void,
        ),
        Effect.map((read) => ({
          verdict: read.error ? undefined : SessionGoal.parseVerdict(read.text),
          cost: read.cost,
          failed: Boolean(read.error),
        })),
      )
    // Two requests at most: a clear first answer is used; an unusable one is asked again; an
    // ambiguous one (a fenced "done" next to prose) is asked to answer in plain lines, and a
    // second ambiguous answer counts as no verdict.
    const first = yield* ask(false)
    if (first.verdict && !first.verdict.ambiguous) return { ...first, missing: false }
    if (
      input.goal.persistent &&
      (first.failed || PersistentCommand.budgetDelta(input.goal.spent + first.cost, input.goal.budget) >= 0)
    )
      return { verdict: undefined, cost: first.cost, missing: false }
    const reasked = first.verdict?.ambiguous === true
    const second = yield* ask(reasked)
    const verdict = second.verdict && !second.verdict.ambiguous ? second.verdict : undefined
    return { verdict, cost: first.cost + second.cost, missing: false, reasked }
  })

  // Background jobs (background subagents, shells) started from this session that still run.
  const backgroundRunning = Effect.fn("SessionGoalRunner.backgroundRunning")(function* (
    sessionID: SessionID,
    since = 0,
  ) {
    const jobs = yield* deps.background.list()
    return jobs.some(
      (job) =>
        job.status === "running" &&
        job.started_at >= since &&
        (job.metadata?.parentSessionId === sessionID || job.metadata?.sessionId === sessionID),
    )
  })

  const restartReason = (goal: SessionGoal.State) => {
    const command = goal.persistent ? "/persistent resume" : "/goal resume"
    return lang() === "ja"
      ? `Sente の終了・再起動で停止しました。${command} で再開できます。`
      : `Stopped when Sente exited or restarted. ${command} continues it.`
  }

  /**
   * At the start of a run. A goal an exited or restarted process left active is stopped,
   * never resumed silently. Records which goal, if any, the run works under.
   */
  const onStart = Effect.fn("SessionGoalRunner.onStart")(function* (session: Session.Info) {
    if (session.parentID) {
      const root = yield* findRoot(session.parentID)
      if (!root) return
      const goal = SessionGoal.read(root.metadata)
      if (goal?.persistent?.otherTasks?.length) {
        const excluded = goal.persistent.otherTasks
        const owned = yield* deps.db
          .all<{
            id: string
          }>(sql`${tree(root.id, excluded, SessionGoal.startedAt(goal))} SELECT id FROM tree WHERE id = ${session.id}`)
          .pipe(Effect.orDie)
        if (!owned.length) return
      }
      // The goal this run works for: the root's active goal; else the goal of the root run that
      // launched it; else, for a run that starts only now (a background subagent launched
      // before the root's run ended), the root's goal if this session was created while that
      // goal was running.
      const createdDuring =
        goal !== undefined &&
        session.time.created >= SessionGoal.startedAt(goal) &&
        session.time.created <= (goal.endedAt ?? goal.updatedAt)
      const inherited =
        goal?.status === "active" ? runKey(goal) : (runGoal.get(root.id) ?? (createdDuring ? runKey(goal) : undefined))
      if (!inherited && liveGoals.size === 0 && stoppedRoots.size === 0) return
      rootOfRun.set(session.id, { root: root.id, goal: inherited })
      if (goal?.status === "active") liveGoals.add(root.id)
      return
    }
    // The user's own new message to the root after a budget stop starts ordinary work: the
    // stopped goal's backstop must not touch what it launches.
    if (stoppedRoots.has(session.id)) {
      const latest = yield* sessions
        .findMessage(session.id, (message) => message.info.role === "user")
        .pipe(Effect.orElseSucceed(() => Option.none<SessionV1.WithParts>()))
      if (Option.isSome(latest) && SessionGoal.interjected(latest.value.parts)) stoppedRoots.delete(session.id)
    }
    if (budgetStopped.delete(session.id)) {
      const stopped = SessionGoal.read(session.metadata)
      if (stopped) yield* note(session.id, stopped)
    }
    const goal = SessionGoal.read(session.metadata)
    if (Persistent.ownedElsewhere(goal)) throw new NamedError.Unknown({ message: Persistent.ownerNotice(lang()) })
    if (goal && SessionGoal.orphaned(goal))
      yield* settle(session.id, { status: "paused", reason: restartReason(goal) }, goal)
    else if (goal?.status === "active") {
      liveGoals.add(session.id)
      runGoal.set(session.id, runKey(goal))
    }
  })

  // The root above a subagent whose parent is `parentID`: from the parent's own run when it is
  // known, else the parent itself when it is the root (one read). A deeper chain is walked
  // only while some goal exists in this runner.
  const findRoot = Effect.fn("SessionGoalRunner.findRoot")(function* (parentID: SessionID) {
    const known = rootOfRun.get(parentID)?.root
    if (known) return yield* sessions.get(SessionID.make(known)).pipe(Effect.orElseSucceed(() => undefined))
    const parent = yield* sessions.get(parentID).pipe(Effect.orElseSucceed(() => undefined))
    if (!parent) return undefined
    if (!parent.parentID) return parent
    if (liveGoals.size === 0 && stoppedRoots.size === 0) return undefined
    return yield* rootOf(parent)
  })

  const rootOf = Effect.fn("SessionGoalRunner.rootOf")(function* (session: Session.Info) {
    let current = session
    for (let depth = 0; current.parentID && depth < 16; depth++) {
      const parent = yield* sessions.get(current.parentID).pipe(Effect.option)
      if (Option.isNone(parent)) break
      current = parent.value
    }
    return current
  })

  /**
   * Before each step. The goal's budget holds between steps too, whatever the permission
   * rules allow (request_cost: allow, --auto), and in subagent sessions below the goal, so a
   * long turn or a delegated task cannot run past it. Returns true to stop the loop.
   */
  const beforeStep = Effect.fn("SessionGoalRunner.beforeStep")(function* (
    session: Session.Info,
    refusal?: "permission" | "question",
  ) {
    if (budgetStopped.delete(session.id)) {
      // A subagent below stopped this goal at its budget; the line goes here, between steps.
      const goal = yield* readGoal(session.id)
      if (goal) yield* note(session.id, goal)
      return true
    }
    const run = session.parentID ? rootOfRun.get(session.id) : undefined
    const rootID = session.parentID ? run?.root : session.id
    if (!rootID) return false
    // A subagent run of a goal that stopped at its budget stops too: while the stop is in
    // memory, or (for a run that started later) as recorded on the stopped goal itself.
    const stopped = stoppedRoots.get(rootID)
    if (run?.goal && stopped && run.goal === stopped.goal) return true
    if (!liveGoals.has(rootID)) {
      if (!run?.goal || run.settled) return false
      const recorded = yield* readGoal(SessionID.make(rootID))
      if (recorded && runKey(recorded) === run.goal && recorded.status !== "active" && recorded.stoppedBy) return true
      // A goal that ended another way, or was replaced, never turns into a budget stop: no need
      // to read it again on later steps of this run.
      if (recorded?.status !== "active") run.settled = true
      return false
    }
    const root = SessionID.make(rootID)
    const goal = yield* readGoal(root)
    if (goal?.status !== "active") {
      liveGoals.delete(rootID)
      return false
    }
    const started = session.parentID ? run?.goal : runGoal.get(rootID)
    if (refusal && !goal.persistent) return false
    if (goal.persistent && started && started !== runKey(goal)) return true
    // A step means the root is awake again: it is no longer waiting on background work.
    const awake =
      goal.waitingSince !== undefined && !session.parentID
        ? (() => {
            const { waitingSince: _, ...rest } = goal
            return rest as SessionGoal.State
          })()
        : goal
    const spent = yield* spentOf(root, awake)
    const current = { ...awake, spent }
    const limit = refusal ? Persistent.refusalReason(refusal, lang()) : Persistent.limit(current, lang())
    if (limit || SessionGoal.overBudget(current)) {
      const reason = limit ?? SessionGoal.budgetReason(current)
      const stop = refusal ? { refused: true } : SessionGoal.overBudget(current) ? { budget: true } : { deadline: true }
      if (session.parentID) {
        // The root writes its closing line between its own steps; an idle root gets it now.
        const busy = yield* deps.isBusy(root)
        if (!(yield* settle(root, { status: "paused", reason, note: !busy, ...stop }, current))) return true
        if (busy) budgetStopped.add(rootID)
        const keep = new Set<string>([session.id])
        for (let at: Session.Info | undefined = session; at?.parentID; ) {
          keep.add(at.parentID)
          at = yield* sessions.get(at.parentID).pipe(Effect.orElseSucceed(() => undefined))
        }
        yield* stopTree(root, current, keep)
      } else {
        if (yield* settle(root, { status: "paused", reason, ...stop }, current))
          yield* stopTree(root, current, new Set([rootID]))
      }
      return true
    }
    // Keep the label under the prompt current, without a write on every step.
    const last = spendWritten.get(rootID) ?? 0
    if (awake !== goal || (Math.abs(spent - goal.spent) >= 0.0001 && Date.now() - last >= SPEND_WRITE_MS)) {
      if (yield* replace(root, goal, current)) spendWritten.set(rootID, Date.now())
    }
    return false
  })

  /**
   * After a finished turn. "none": no active goal, the caller goes on (todo follow-up).
   * "continue": run the loop again (a continuation, or new input to answer). "break": stop.
   */
  const afterTurn = Effect.fn("SessionGoalRunner.afterTurn")(function* (input: {
    session: Session.Info
    lastUser: SessionV1.User
    messages: SessionV1.WithParts[]
    orphan: boolean
  }) {
    if (input.session.parentID) return "none" as const
    const sessionID = input.session.id
    if (budgetStopped.delete(sessionID)) {
      const stopped = yield* readGoal(sessionID)
      if (stopped) yield* note(sessionID, stopped)
      return "break" as const
    }
    if (!liveGoals.has(sessionID)) return "none" as const
    const goal = yield* readGoal(sessionID)
    if (goal?.status !== "active") return "none" as const
    // A turn left with an interrupted tool ends the goal (the loop exits and afterLoop stops
    // it); it never falls through to the todo follow-up.
    if (input.orphan) return "break" as const
    const language = lang()
    const interjection =
      language === "ja" ? "利用者の入力があったため一時停止しました。" : "Paused because the user sent a message."
    // The user typed while the goal ran and this turn answered them: they took over.
    if (
      !goal.persistent &&
      SessionGoal.interjected(input.messages.find((message) => message.info.id === input.lastUser.id)?.parts ?? [])
    ) {
      yield* settle(sessionID, { status: "paused", reason: interjection })
      return "break" as const
    }
    // A final model response can spend the remaining allowance. Account for
    // it before entering a wait, even if no further step or review runs.
    const { waitingSince, ...rest } = goal
    const current = { ...rest, spent: yield* spentOf(sessionID, goal) }
    if (SessionGoal.overBudget(current)) {
      const stopped = yield* settle(
        sessionID,
        { status: "paused", reason: SessionGoal.budgetReason(current, language), budget: true },
        current,
      )
      if (stopped) yield* stopTree(sessionID, current, new Set([String(sessionID)]))
      return "break" as const
    }
    // A turn that only started background work does not count as a round. The job's result
    // wakes the session; if it never comes, the goal stops after the wait limit.
    if (yield* backgroundRunning(sessionID, goal.persistent ? SessionGoal.startedAt(goal) : 0)) {
      const since = waitingSince ?? Date.now()
      const limit = Math.min(SessionGoal.waitLimit(), goal.persistent ? goal.persistent.deadline - since : Infinity)
      const waitReason =
        language === "ja"
          ? `バックグラウンド作業の結果を${Math.round(limit / 60_000)}分待っても届かなかったため停止しました。`
          : `Stopped: background work did not report within ${Math.round(limit / 60_000)} minutes.`
      const stopWaiting = (current: SessionGoal.State) =>
        Effect.gen(function* () {
          const deadline = Boolean(current.persistent && Date.now() >= current.persistent.deadline)
          const stopped = yield* settle(
            sessionID,
            {
              status: "paused",
              reason: deadline ? Persistent.deadlineReason(language, current.persistent) : waitReason,
              deadline,
            },
            current,
          )
          if (stopped && current.persistent) {
            yield* stopTree(sessionID, current, new Set([sessionID]))
            releaseStopped(sessionID)
          }
        })
      if (Date.now() - since >= limit) {
        yield* stopWaiting(current)
        return "break" as const
      }
      if (waitingSince === undefined) {
        const waiting = { ...current, waitingSince: since }
        if (yield* replace(sessionID, goal, waiting))
          yield* Effect.sleep(`${limit} millis`).pipe(
            Effect.andThen(
              Effect.gen(function* () {
                const now = yield* readGoal(sessionID)
                if (now?.status === "active" && SessionGoal.sameRun(now, waiting) && now.waitingSince === since)
                  yield* stopWaiting(now)
              }),
            ),
            Effect.ignore,
            Effect.forkIn(deps.scope),
          )
      } else if (goal.spent !== current.spent) {
        yield* replace(sessionID, goal, { ...current, waitingSince })
      }
      return "break" as const
    }
    // The last answer is already visible while the reviewer is still working.
    // Publish this phase separately so no decision below inherits it.
    if (current.persistent) {
      const checking = { ...current, persistent: { ...current.persistent, reviewing: true } }
      if (!(yield* replace(sessionID, goal, checking))) return "break" as const
    }
    const judged = yield* judge({ goal: current, sessionID, user: input.lastUser, messages: input.messages })
    if (judged.missing) {
      yield* settle(sessionID, { status: "paused", reason: yield* noJudgeModel(language) }, current)
      return "break" as const
    }
    const charged = {
      ...current,
      judgeCost: current.judgeCost + judged.cost,
      spent: current.spent + judged.cost,
      ...("reasked" in judged && judged.reasked ? { reasked: (current.reasked ?? 0) + 1 } : {}),
    }
    // The reviewer took a while: the user may have typed, cleared the goal or set a new one.
    const latest = yield* readGoal(sessionID)
    const newest = yield* sessions
      .findMessage(sessionID, (message) => message.info.role === "user")
      .pipe(Effect.orElseSucceed(() => Option.none<SessionV1.WithParts>()))
    const newer = Option.isSome(newest) && newest.value.info.id !== input.lastUser.id ? newest.value : undefined
    if (latest?.status !== "active" || !SessionGoal.sameRun(latest, goal))
      return newer ? ("continue" as const) : ("break" as const)
    if (newer) {
      if (!goal.persistent && SessionGoal.interjected(newer.parts))
        yield* settle(sessionID, { status: "paused", reason: interjection }, charged)
      else yield* replace(sessionID, goal, steered(charged))
      return "continue" as const
    }
    const next = judged.verdict?.next
    const reviewed = charged.persistent
      ? { ...charged, persistent: { ...charged.persistent, next: next && next !== "-" ? next : undefined } }
      : charged
    if (reviewed.persistent && SessionGoal.overBudget(reviewed) && judged.verdict?.verdict !== "done") {
      if (
        yield* settle(
          sessionID,
          { status: "paused", reason: SessionGoal.budgetReason(reviewed, language), budget: true },
          reviewed,
        )
      )
        yield* stopTree(sessionID, reviewed, new Set([sessionID]))
      return "break" as const
    }
    const decision = SessionGoal.decide(reviewed, judged.verdict, Date.now(), language)
    yield* Effect.logInfo("goal review", {
      "session.id": sessionID,
      decision: decision.type,
      round: reviewed.rounds,
      reason: decision.reason,
    })
    if (decision.type !== "continue") {
      // Met, but the review that said so pushed spend past the budget: say so in the line.
      const reason =
        decision.type === "complete" && PersistentCommand.budgetDelta(reviewed.spent, reviewed.budget) > 0
          ? `${decision.reason} ${SessionGoal.judgeOverrunNote(reviewed, language)}`
          : decision.reason
      yield* settle(sessionID, { status: decision.type === "complete" ? "complete" : "paused", reason }, reviewed)
      return "break" as const
    }
    const pace = decision.goal.persistent
    if (pace?.interval) {
      const wakeAt = Date.now() + pace.interval
      if (wakeAt >= pace.deadline) {
        const reason = Persistent.deadlineReason(language, pace, true)
        yield* settle(sessionID, { status: "paused", reason, deadline: true }, reviewed)
        return "break" as const
      }
      const waiting = { ...reviewed, reason: decision.reason, persistent: { ...pace, wakeAt } }
      const latch = yield* Latch.make()
      resting.set(sessionID, latch)
      const outcome = yield* Effect.gen(function* () {
        if (!(yield* replace(sessionID, goal, waiting))) return "stop"
        const user = yield* sessions
          .findMessage(sessionID, (message) => message.info.role === "user")
          .pipe(Effect.orDie)
        const changed = Option.isSome(user) && user.value.info.id !== input.lastUser.id
        if (changed || Option.isSome(yield* latch.await.pipe(Effect.timeoutOption(Math.max(0, wakeAt - Date.now()))))) {
          // Steering takes priority. No automatic round has been spent yet.
          return (yield* replace(sessionID, goal, steered(waiting))) ? "steered" : "stop"
        }
        return "elapsed"
      }).pipe(Effect.ensuring(Effect.sync(() => resting.delete(sessionID))))
      if (outcome === "stop") return "break" as const
      if (outcome === "steered") return "continue" as const
      if (Date.now() >= pace.deadline) {
        yield* settle(
          sessionID,
          { status: "paused", reason: Persistent.deadlineReason(language, pace), deadline: true },
          waiting,
        )
        return "break" as const
      }
    }
    if (!(yield* replace(sessionID, goal, decision.goal))) return "break" as const
    const goalMsg: SessionV1.User = {
      id: MessageID.ascending(),
      role: "user",
      sessionID,
      time: { created: Date.now() },
      agent: input.lastUser.agent,
      model: input.lastUser.model,
    }
    yield* sessions.updateMessage(goalMsg)
    yield* sessions.updatePart({
      id: PartID.ascending(),
      messageID: goalMsg.id,
      sessionID,
      type: "text",
      synthetic: true,
      text: SessionGoal.continuation(decision.goal, decision.reason, decision.next, language),
      metadata: { source: SessionGoal.METADATA_KEY, goalID: goal.id },
      time: { start: Date.now(), end: Date.now() },
    })
    return "continue" as const
  })

  /** Re-states an active goal after compaction dropped its kickoff (see SessionGoal.withReminder). */
  const modelMessages = Effect.fn("SessionGoalRunner.modelMessages")(function* <T extends { role: string }>(
    session: Session.Info,
    modelMsgs: T[],
    history: SessionV1.WithParts[],
    make: (text: string) => T,
  ) {
    if (session.parentID) return modelMsgs
    const goal = yield* readGoal(session.id)
    if (
      goal?.status !== "active" ||
      !goal.persistent ||
      !history.some((m) => m.info.role === "assistant" && m.info.summary)
    )
      return SessionGoal.withReminder(modelMsgs, goal, history, make)
    const visible = new Set<string>(history.flatMap((message) => message.parts.map((part) => part.id)))
    const recent = yield* Persistent.steering(deps.db, session.id, goal.id)
    const missing = recent.filter((part) => !visible.has(part.id)).map((part) => part.text)
    return SessionGoal.withReminder(modelMsgs, goal, history, make, missing)
  })

  /**
   * However the loop ends (error, refused approval, interrupt, a defect), an active goal
   * must not stay "running" with nothing driving it. A goal waiting on background work stays
   * active: the job's result wakes the session.
   */
  const afterLoop = (sessionID: SessionID, exit: Exit.Exit<unknown, unknown>) =>
    Effect.gen(function* () {
      const cancelled = userCancelled.delete(sessionID)
      const started = runGoal.get(sessionID)
      const root = rootOfRun.get(sessionID)?.root ?? sessionID
      rootOfRun.delete(sessionID)
      if (root === sessionID) runGoal.delete(sessionID)
      releaseStopped(root)
      if (budgetStopped.delete(sessionID)) {
        const stopped = yield* readGoal(sessionID)
        if (stopped) yield* note(sessionID, stopped)
      }
      const goal = yield* readGoal(sessionID)
      if (goal?.status !== "active" || goal.waitingSince !== undefined || Persistent.ownedElsewhere(goal)) return
      if (goal.persistent && started && started !== runKey(goal)) return
      const ja = lang() === "ja"
      const reason = cancelled
        ? ja
          ? "利用者が中断しました。"
          : "Interrupted by the user."
        : Exit.isSuccess(exit)
          ? ja
            ? "ターンがエラー・承認拒否などで途中終了したため停止しました。"
            : "Stopped because the turn ended early (an error or a refused approval)."
          : Cause.hasInterruptsOnly(exit.cause)
            ? ja
              ? "実行が中断されたため停止しました。"
              : "Stopped because the run was interrupted."
            : ja
              ? "エラーで停止しました。"
              : "Stopped after an error."
      yield* settle(sessionID, { status: "paused", reason }, goal)
    }).pipe(Effect.catchCause((cause) => Effect.logWarning("failed to stop goal", { cause: Cause.pretty(cause) })))

  /**
   * The user interrupts: stop the run first, then end the goal, so its closing line lands
   * after the interrupted message instead of inside it.
   */
  const cancel = Effect.fn("SessionGoalRunner.cancel")(function* (sessionID: SessionID) {
    const current = yield* readGoal(sessionID)
    if (Persistent.ownedElsewhere(current)) {
      yield* deps.toast(Persistent.ownerNotice(lang()), "warning")
      return
    }
    const task = current?.persistent && current.status === "active" ? current : undefined
    userCancelled.add(sessionID)
    yield* deps
      .cancelRun(sessionID, task && SessionGoal.startedAt(task))
      .pipe(Effect.ensuring(Effect.sync(() => userCancelled.delete(sessionID))))
    if (task && SessionGoal.sameRun(yield* readGoal(sessionID), task)) {
      yield* stopTree(sessionID, task, new Set([sessionID]))
      releaseStopped(sessionID)
    }
    if (current?.status === "active")
      yield* settle(
        sessionID,
        {
          status: "paused",
          reason: lang() === "ja" ? "利用者が中断しました。" : "Interrupted by the user.",
        },
        current,
      )
  })

  // What a command returns when it starts no turn: the latest message, or an empty
  // placeholder for a session with no messages yet.
  const currentMessage = Effect.fn("SessionGoalRunner.currentMessage")(function* (input: CommandInput) {
    const msgs = yield* sessions.messages({ sessionID: input.sessionID, limit: 1 }).pipe(Effect.orDie)
    if (msgs.length > 0) return yield* deps.lastAssistant(input.sessionID)
    const model = input.model ? Provider.parseModel(input.model) : yield* deps.currentModel(input.sessionID)
    const placeholder: SessionV1.WithParts = {
      info: {
        id: MessageID.ascending(),
        role: "user",
        sessionID: input.sessionID,
        time: { created: Date.now() },
        agent: input.agent ?? (yield* deps.defaultAgent()),
        model: { providerID: model.providerID, modelID: model.modelID },
      },
      parts: [],
    }
    return placeholder
  })

  /**
   * `/goal …` from any client. Returns undefined when a user's own `goal` command should run
   * as a normal template instead (the default when one exists: its text may forbid automatic
   * continuation). `--loop` (sent by `sente run --goal`) or SENTE_GOAL_LOOP=1 picks the
   * built-in loop, without the custom text.
   */
  const command = Effect.fn("SessionGoalRunner.command")(function* (input: CommandInput) {
    const language = lang()
    const ja = language === "ja"
    const persistent = input.command === "persistent"
    const parsed = persistent
      ? PersistentCommand.parse(input.arguments, language)
      : SessionGoal.parse(input.arguments, language)
    const commands = (yield* deps.config.get()).command
    const custom = Boolean(commands?.goal)
    const info = yield* sessions.get(input.sessionID).pipe(Effect.orDie)
    const current = SessionGoal.read(info.metadata)
    const forced = "loop" in parsed && parsed.loop === true
    const warn = (message: string) => deps.toast(message, "warning").pipe(Effect.andThen(currentMessage(input)))
    const changed = () =>
      warn(ja ? "状態が変わりました。もう一度確認してください。" : "The task changed. Check its status again.")
    if (persistent && commands?.persistent && !current?.persistent) return undefined
    // A built-in goal already on the session (started by `sente run --goal` or `/goal --loop`)
    // is always shown, cleared and resumed here, whatever the user's own command does.
    const ownsGoal = current !== undefined && parsed.type !== "set"
    if (!persistent && !forced && !ownsGoal && !SessionGoal.useLoop(custom)) {
      if (custom && !customNoticed) {
        customNoticed = true
        yield* deps.toast(SessionGoal.customNotice(language))
      }
      return undefined
    }
    // Show, clear and invalid input answer with a notice, not an error event.
    if (parsed.type === "invalid") {
      yield* deps.toast(parsed.reason, "warning")
      return yield* currentMessage(input)
    }
    if (parsed.type === "show") {
      yield* deps.toast(
        persistent && !current?.persistent
          ? PersistentCommand.usage(language)
          : SessionGoal.describe(current, language),
      )
      return yield* currentMessage(input)
    }
    if (persistent && current && !current.persistent && (parsed.type !== "set" || current.status !== "complete"))
      return yield* warn(
        ja
          ? "この会話には /goal があります。/goal で確認してください。"
          : "This session has a goal. Use /goal to inspect it.",
      )
    if (Persistent.ownedElsewhere(current)) return yield* warn(Persistent.ownerNotice(language))
    if (parsed.type === "pause") {
      if (current?.status !== "active")
        return yield* warn(ja ? "実行中の Persistent はありません。" : "No active Persistent task.")
      yield* cancel(input.sessionID)
      return yield* currentMessage(input)
    }
    if (parsed.type === "clear") {
      if (current) {
        if (!(yield* writeGoal(input.sessionID, current, undefined))) return yield* changed()
        liveGoals.delete(input.sessionID)
        spendWritten.delete(input.sessionID)
        // Clearing a running goal also stops the turn it is in.
        if (current.status === "active") {
          yield* deps.cancelRun(input.sessionID, current.persistent ? SessionGoal.startedAt(current) : undefined)
          if (current.persistent) {
            yield* stopTree(input.sessionID, current, new Set([input.sessionID]))
            releaseStopped(input.sessionID)
          }
        }
      }
      yield* deps.toast(
        current
          ? language === "ja"
            ? "ゴールを解除しました"
            : "Goal cleared"
          : SessionGoal.describe(undefined, language),
      )
      return yield* currentMessage(input)
    }
    if (parsed.type === "set" && current?.persistent && current.status !== "complete")
      return yield* warn(
        ja
          ? "継続中の依頼があります。修正はそのまま入力し、入れ替えるには /persistent clear を使ってください。"
          : "A task is open. Send feedback as a message, or use /persistent clear before replacing it.",
      )
    if ((persistent || (parsed.type === "resume" && current?.persistent)) && (yield* deps.isBusy(input.sessionID)))
      return yield* warn(
        ja
          ? "会話が実行中です。今の処理が終わってから開始してください。"
          : "This session is busy. Start after the current turn finishes.",
      )
    // The run loop never drives a subagent's goal, so one set there would stay "running".
    if (info.parentID) {
      yield* deps.toast(
        language === "ja"
          ? "サブエージェントの会話ではゴールを設定できません。"
          : "A goal cannot be set in a subagent session.",
        "warning",
      )
      return yield* currentMessage(input)
    }
    if (parsed.type === "resume" && current?.status !== "paused") {
      yield* deps.toast(
        language === "ja" ? "再開できる停止中のゴールはありません。" : "No paused goal to resume.",
        "warning",
      )
      return yield* currentMessage(input)
    }

    const model = input.model ? Provider.parseModel(input.model) : yield* deps.currentModel(input.sessionID)
    const mode = persistent || (parsed.type === "resume" && current?.persistent !== undefined)
    const excluded = mode ? yield* otherTasks(input.sessionID) : undefined
    const baseCost = yield* treeCost(input.sessionID, excluded)
    const priced = yield* deps.provider.getModel(model.providerID, model.modelID).pipe(Effect.option)
    const free =
      Option.isSome(priced) && priced.value.cost.input === 0 && priced.value.cost.output === 0
        ? mode
          ? Persistent.freeModelNote(language)
          : SessionGoal.freeModelNote(language)
        : undefined
    const initial = (() => {
      if (parsed.type === "set")
        return persistent ? Persistent.start(parsed, baseCost) : SessionGoal.create({ ...parsed, baseCost })
      if (!current) return undefined
      return current.persistent ? Persistent.resume(current, parsed, baseCost) : SessionGoal.restart(current, baseCost)
    })()
    if (!initial) return yield* currentMessage(input)
    const fresh = {
      ...initial,
      ...(free ? { note: free } : {}),
      ...(initial.persistent
        ? {
            persistent: {
              ...initial.persistent,
              runID: input.messageID ?? MessageID.ascending(),
              ...(excluded ? { otherTasks: excluded } : {}),
            },
          }
        : {}),
    }
    const limit = Persistent.limit(fresh, language, Date.now(), parsed.type === "resume")
    if (limit) return yield* warn(limit)
    // No small model for the reviewer: keep the goal (so /goal shows why) but do not start.
    const blocked = (yield* judgeModel(model.providerID)) ? undefined : yield* noJudgeModel(language)
    // A noReply prompt starts no loop; an active goal would sit there "running".
    const resume = mode ? "/persistent resume" : "/goal resume"
    const waiting =
      input.noReply === true
        ? language === "ja"
          ? `まだ開始していません。${resume} で開始します。`
          : `Not started yet. ${resume} starts it.`
        : undefined
    const stopped = blocked ?? waiting
    const goal: SessionGoal.State = stopped ? { ...fresh, status: "paused", reason: stopped } : fresh
    if (!(yield* writeGoal(input.sessionID, current, goal))) return yield* changed()
    // A new goal starts clean: no budget stop or pending line from an earlier one applies.
    budgetStopped.delete(input.sessionID)
    stoppedRoots.delete(input.sessionID)
    if (goal.status === "active") liveGoals.add(input.sessionID)
    if (blocked) {
      yield* deps.toast(blocked, "warning")
      return yield* currentMessage(input)
    }
    if (free && !mode) yield* deps.toast(free, "warning")
    const parts =
      parsed.type === "resume"
        ? [
            {
              type: "text" as const,
              text: mode
                ? `∞ Persistent · ${ja ? "再開" : "Resumed"} · ${goal.objective}`
                : language === "ja"
                  ? `ゴールを再開: ${goal.objective}`
                  : `Goal resumed: ${goal.objective}`,
              metadata: { source: SessionGoal.METADATA_KEY, goalID: goal.id },
            },
            ...SessionGoal.kickoff(goal, language).slice(1),
          ]
        : SessionGoal.kickoff(goal, language)
    const result = yield* deps
      .prompt({
        sessionID: input.sessionID,
        messageID: goal.persistent?.runID ? MessageID.make(goal.persistent.runID) : input.messageID,
        model,
        agent: input.agent,
        variant: input.variant,
        noReply: input.noReply,
        parts: [...parts, ...(input.parts ?? [])],
      })
      .pipe(
        Effect.onError((cause) =>
          Effect.gen(function* () {
            // Losing a client connection can interrupt the command even though
            // the session has admitted the message and is still running. Its
            // afterLoop hook owns that transition, including the latest costs.
            if (!mode || (yield* deps.isBusy(input.sessionID))) return
            const active = yield* readGoal(input.sessionID)
            if (active?.status !== "active" || !SessionGoal.sameRun(active, goal)) return
            const reason = Cause.hasInterruptsOnly(cause)
              ? restartReason(active)
              : ja
                ? "依頼を開始できませんでした。"
                : "Could not start the task."
            yield* settle(input.sessionID, { status: "paused", reason }, active)
          }),
        ),
      )
    yield* deps.executed(input, result.info.id)
    return result
  })

  // Goals a process left active when it exited or restarted are shown as stopped, not
  // running. Goals of another live process (a TUI next to a `sente run`) are left alone.
  yield* Effect.gen(function* () {
    const rows = yield* deps.db
      .select({ id: SessionTable.id, metadata: SessionTable.metadata })
      .from(SessionTable)
      .where(sql`json_extract(${SessionTable.metadata}, '$.goal.status') = 'active'`)
      .all()
      .pipe(Effect.orDie)
    for (const row of rows) {
      const goal = SessionGoal.read(row.metadata ?? undefined)
      if (!goal || !SessionGoal.orphaned(goal)) continue
      if (goal.persistent) {
        // Recompute recorded work costs missed by the throttled live label
        // and guard against a concurrent clear, replacement or explicit resume.
        yield* settle(SessionID.make(row.id), { status: "paused", reason: restartReason(goal), note: false }, goal)
        continue
      }
      const { waitingSince: _, ...rest } = goal
      const metadata = SessionGoal.withGoal(row.metadata ?? undefined, {
        ...rest,
        status: "paused",
        reason: restartReason(goal),
        updatedAt: Date.now(),
      })
      yield* sessions
        .setMetadata({ sessionID: SessionID.make(row.id), metadata })
        .pipe(
          Effect.catchCause(() =>
            deps.db.update(SessionTable).set({ metadata }).where(eq(SessionTable.id, row.id)).run().pipe(Effect.ignore),
          ),
        )
    }
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("failed to stop goals left by an earlier process", { cause: Cause.pretty(cause) }),
    ),
    Effect.forkIn(deps.scope),
  )

  return {
    onStart,
    beforeStep,
    afterTurn,
    modelMessages,
    afterLoop,
    cancel,
    command,
    timed,
    wake,
    snapshotForTest: snapshot,
  }
})
