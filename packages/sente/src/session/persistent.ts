export * as Persistent from "./persistent"

import type { Database } from "@sente-ai/core/database/database"
import { PersistentCommand } from "@sente-ai/core/session/persistent"
import { MessageTable, PartTable, SessionTable } from "@sente-ai/core/session/sql"
import type { SessionV1 } from "@sente-ai/core/v1/session"
import { sql } from "drizzle-orm"
import { Effect } from "effect"
import { SessionGoal } from "./goal"
import type { SessionID } from "./schema"

type Language = "ja" | "en"

// If a busy child is explicitly opened again with task_id, include its
// subtree only from that invocation. Both the tool receipt and its time
// survive a process restart. No part lookup is needed on the common path.
export function scopedTree(sessionID: SessionID, excluded: string[], startedAt: number) {
  return sql`WITH RECURSIVE prior(id, claimed) AS (
      SELECT ${SessionTable.id}, MIN(${PartTable.time_created})
      FROM ${SessionTable}
      LEFT JOIN ${PartTable} ON ${PartTable.session_id} = ${SessionTable.parent_id}
        AND ${PartTable.time_created} >= ${startedAt}
        AND json_extract(${PartTable.data}, '$.tool') = 'task'
        AND json_extract(${PartTable.data}, '$.state.input.task_id') = ${SessionTable.id}
        AND json_extract(${PartTable.data}, '$.state.metadata.sessionId') = ${SessionTable.id}
      WHERE ${SessionTable.id} IN (SELECT value FROM json_each(${JSON.stringify(excluded)}))
      GROUP BY ${SessionTable.id}
    ), tree(id, since) AS (
      SELECT ${sessionID}, 0
      UNION ALL
      SELECT ${SessionTable.id}, MAX(tree.since, COALESCE(prior.claimed, 0))
      FROM ${SessionTable} JOIN tree ON ${SessionTable.parent_id} = tree.id
      LEFT JOIN prior ON prior.id = ${SessionTable.id}
      WHERE prior.id IS NULL OR prior.claimed IS NOT NULL
    )`
}

export function ownedElsewhere(goal: SessionGoal.State | undefined) {
  return Boolean(
    goal?.persistent &&
      goal.status === "active" &&
      goal.owner?.boot !== SessionGoal.boot() &&
      !SessionGoal.orphaned(goal),
  )
}

export function ownerNotice(lang: Language) {
  return lang === "ja"
    ? "別のプロセスで実行中です。開始した画面で操作してください。"
    : "Running in another process. Use the original session to control it."
}

export function start(
  input: PersistentCommand.Limits & { objective: string },
  baseCost: number,
  now = Date.now(),
): SessionGoal.State {
  return {
    ...SessionGoal.create({ ...input, baseCost }, now),
    persistent: { deadline: now + (input.duration ?? PersistentCommand.DAY), interval: input.interval },
  }
}

/** Preserve total usage and the original deadline across pauses. Exclude work
 * done in this session while paused from the next cost delta. */
export function resume(
  goal: SessionGoal.State,
  limits: PersistentCommand.Limits & { type: "resume" },
  baseCost: number,
  now = Date.now(),
): SessionGoal.State {
  const prior = goal.persistent
  return {
    ...goal,
    reason: undefined,
    endedAt: undefined,
    stoppedBy: undefined,
    waitingSince: undefined,
    note: undefined,
    persistent: {
      deadline: limits.duration ? now + limits.duration : (prior?.deadline ?? now),
      interval: limits.interval ?? prior?.interval,
      next: prior?.next,
    },
    status: "active",
    budget: limits.budget ?? goal.budget,
    maxRounds: limits.maxRounds ?? goal.maxRounds,
    baseCost: baseCost - Math.max(0, goal.spent - goal.judgeCost),
    owner: SessionGoal.ownerNow(),
    repeats: 0,
    startedAt: now,
    updatedAt: now,
  }
}

export function refusalReason(kind: "permission" | "question", lang: Language) {
  if (kind === "question")
    return lang === "ja" ? "質問が閉じられたため停止しました。" : "Paused because the question was dismissed."
  return lang === "ja"
    ? "操作が許可されなかったため停止しました。再開前に対象の操作を確認してください。"
    : "Paused because permission was refused. Check the blocked action before resuming."
}

export function deadlineReason(lang: Language, mode?: PersistentCommand.State, missed = false) {
  // Resume retains the polling interval. A shorter window could never run.
  const hours = Math.min(24, Math.max(1, Math.ceil((2 * (mode?.interval ?? 0)) / 3_600_000)))
  const example = `/persistent resume --for ${hours}h`
  if (lang === "ja")
    return (missed ? "次の確認が期限に間に合いません。" : "期限に達しました。") + `延長する例　${example}`
  return (missed ? "The next check would miss the deadline." : "Time limit reached.") + ` To extend it, try ${example}`
}

export function limit(goal: SessionGoal.State, lang: Language, now = Date.now(), resuming = false) {
  if (!goal.persistent) return undefined
  const ja = lang === "ja"
  if (resuming && PersistentCommand.atCeiling(goal)) return PersistentCommand.ceilingReason(lang)
  if (SessionGoal.overBudget(goal)) return SessionGoal.budgetReason(goal, lang)
  if (now >= goal.persistent.deadline) return deadlineReason(lang, goal.persistent)
  if (resuming && goal.rounds >= goal.maxRounds)
    return ja
      ? "継続回数の上限です。/persistent resume --max-rounds で新しい合計回数を指定してください。"
      : "Round limit reached. Set a new total with /persistent resume --max-rounds."
  if (resuming && goal.persistent.interval && goal.persistent.interval >= goal.persistent.deadline - now)
    return ja
      ? "残り時間より短い --every、または新しい --for を指定してください。"
      : "Set --every below the time left or provide a new --for."
  return undefined
}

// Keep user corrections on their original text parts. No copy of the prompt
// goes into the session list, and work done while paused is not attributed.
export function mark(goal: SessionGoal.State | undefined, part: SessionV1.Part): SessionV1.Part {
  if (goal?.status !== "active" || !goal.persistent || part.type !== "text" || !SessionGoal.interjected([part]))
    return part
  return { ...part, metadata: { ...part.metadata, persistentTask: goal.id } }
}

/** Recover recent corrections if the context summary or clipped review lost
 * them. The query is scoped to one task and only joins user messages. */
export const steering = Effect.fn("Persistent.steering")(function* (
  db: Database.Interface["db"],
  sessionID: SessionID,
  goalID: string,
) {
  const rows = yield* db
    .all<{ id: string; text: string }>(
      sql`SELECT ${PartTable.id} AS id, json_extract(${PartTable.data}, '$.text') AS text
        FROM ${MessageTable} JOIN ${PartTable} ON ${PartTable.message_id} = ${MessageTable.id}
        WHERE ${MessageTable.session_id} = ${sessionID}
          AND json_extract(${MessageTable.data}, '$.role') = 'user'
          AND json_extract(${PartTable.data}, '$.metadata.persistentTask') = ${goalID}
          AND json_extract(${PartTable.data}, '$.type') = 'text'
          AND NOT coalesce(json_extract(${PartTable.data}, '$.ignored'), 0)
          AND NOT coalesce(json_extract(${PartTable.data}, '$.synthetic'), 0)
        ORDER BY ${MessageTable.time_created} DESC, ${MessageTable.id} DESC, ${PartTable.id} DESC LIMIT 8`,
    )
    .pipe(Effect.orDie)
  return rows.reverse().map(({ id, text }) => ({ id, text: SessionGoal.clip(text, 400, 350) }))
})

export function freeModelNote(lang: Language) {
  return lang === "ja"
    ? "モデルの登録単価が $0 です。表示額は実際の請求と異なる場合があります。期限と継続回数の上限は有効です。"
    : "This model lists a $0 rate. Recorded costs may differ from billing. Time and round limits still apply."
}
