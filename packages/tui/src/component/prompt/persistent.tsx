import { PersistentCommand } from "@sente-ai/core/session/persistent"
import { useTerminalDimensions } from "@opentui/solid"
import { createEffect, createMemo, createSignal, on, onCleanup, Show } from "solid-js"
import { useLanguage } from "../../context/language"
import { useLocal } from "../../context/local"
import { useSDK } from "../../context/sdk"
import { useSync } from "../../context/sync"
import { useTheme } from "../../context/theme"
import { useDialog } from "../../ui/dialog"
import { DialogSelect } from "../../ui/dialog-select"
import { useToast } from "../../ui/toast"
import { errorMessage } from "../../util/error"
import { type GoalInfo, costLine, money, persistentStatus } from "../../util/goal"
import { Loop } from "../../util/loop"
import { useBindings } from "../../keymap"

export function usePersistent(props: {
  session: () => string | undefined
  goal: () => GoalInfo | undefined
  busy: () => boolean
  disabled: () => boolean
  looping: () => boolean
  edit: (input: string) => boolean
}) {
  const sync = useSync()
  const sdk = useSDK()
  const local = useLocal()
  const dialog = useDialog()
  const toast = useToast()
  const language = useLanguage()
  const t = language.text
  const dimensions = useTerminalDimensions()
  const { theme } = useTheme()
  const [armed, setArmed] = createSignal(false)
  const command = createMemo(() => sync.data.command.find((item) => item.name === "persistent"))
  const available = () => command()?.description === PersistentCommand.DESCRIPTION
  const limits = createMemo(() => {
    const parsed = PersistentCommand.parse(command()?.template ?? "", "en")
    if (parsed.type !== "set" || parsed.objective !== "$ARGUMENTS" || !parsed.budget || !parsed.maxRounds)
      return t("上限は接続先の設定に従います", "Limits depend on the server")
    return t(
      `標準 24時間・$${parsed.budget}・${parsed.maxRounds}回`,
      `Defaults 24h / $${parsed.budget} / ${parsed.maxRounds} rounds`,
    )
  })
  const task = createMemo(() => (props.goal()?.persistent ? props.goal() : undefined))
  const open = () => task() && task()?.status !== "complete"
  const show = () => armed() || Boolean(open())
  const loopNotice = () =>
    t("この会話の /loop を止めてから開始してください。", "Stop /loop in this session before starting.")
  createEffect(on(props.session, () => setArmed(false), { defer: true }))
  createEffect(() => {
    if (open()) setArmed(false)
  })

  function warn(message: string) {
    toast.show({ variant: "warning", message, duration: 7000 })
    return false as const
  }

  function arm() {
    if (props.looping()) return warn(loopNotice())
    if (props.busy() || (props.goal() && props.goal()?.status !== "complete"))
      return warn(t("進行中の作業を終えてから開始してください。", "Finish the open task first."))
    setArmed(true)
    return true
  }

  function control(action: string): void {
    if (action === "arm") return void arm()
    if (action === "off") return void setArmed(false)
    const sessionID = props.session()
    const goal = task()
    if (!sessionID || !goal || props.disabled()) return undefined
    if (action === "resume") {
      if (props.looping()) return void warn(loopNotice())
      const flags = PersistentCommand.requiredLimits(goal)
      if (flags.length) {
        const prefix = `/persistent resume ${flags[0]} `
        if (!props.edit(prefix)) return void warn(`${prefix}…`)
        return void warn(
          t("上限を明示してください。予算と回数は累計です。", "Enter limits. Cost and round limits are totals.") +
            " " +
            flags.join(" "),
        )
      }
    }
    const model = local.model.current()
    return void sdk.client.session
      .command(
        {
          sessionID,
          command: "persistent",
          arguments: action,
          agent: local.agent.current()?.name,
          model: model ? `${model.providerID}/${model.modelID}` : undefined,
          variant: local.model.variant.current(),
        },
        { throwOnError: true },
      )
      .catch((error) => warn(errorMessage(error)))
  }

  function panel() {
    const compact = () => dimensions().width < 56
    const options = () => {
      if (task()?.status === "active")
        return [{ value: "pause", title: t("一時停止", "Pause"), footer: "/persistent pause" }]
      const clear = { value: "clear", title: t("依頼を解除", "Clear task"), footer: "/persistent clear" }
      const goal = task()
      if (goal?.status === "paused") {
        if (PersistentCommand.atCeiling(goal)) return [clear]
        const flags = PersistentCommand.requiredLimits(goal)
        const title = flags.length
          ? t("上限を指定して再開", "Set limits to resume")
          : compact()
            ? t("再開", "Resume")
            : t("続きから再開", "Resume")
        const footer = flags.length ? (compact() ? "" : flags.join(" ")) : "/persistent resume"
        return [{ value: "resume", title, footer }, clear]
      }
      const toggle = armed()
        ? { value: "off", title: t("通常の入力に戻す", "Use normal input"), footer: "/persistent off" }
        : { value: "arm", title: t("次の依頼で使う", "Use for next task"), footer: "/persistent on" }
      return task() && !armed() ? [toggle, clear] : [toggle]
    }
    const line = (value: string) => value.replace(/\s+/g, " ").trim()
    dialog.replace(() => (
      <DialogSelect
        title="∞ Persistent"
        titleView={
          <box gap={1} flexShrink={1}>
            <text fg={theme.primary}>
              <b>∞ Persistent</b> {armed() ? t("入力待ち", "Ready") : persistentStatus(task(), language.current())}
            </text>
            <Show
              when={!armed() && task()}
              fallback={
                <box>
                  <text fg={theme.text}>
                    {t("完了条件を確かめ、残りの作業を続けます。", "Check the outcome and continue unfinished work.")}
                  </text>
                  <text fg={theme.textMuted}>
                    {t(
                      "途中の指示も反映します。追加の利用料がかかる場合があります。",
                      "Steer while it runs. Extra model usage may cost more.",
                    )}
                  </text>
                  <text fg={theme.textMuted}>{limits()}</text>
                  <text fg={theme.textMuted}>/persistent --for 1h --budget 2 {t("依頼", "task")}</text>
                </box>
              }
            >
              {(goal) => (
                <box>
                  <text fg={theme.text} maxHeight={2} truncate>
                    {line(goal().objective)}
                  </text>
                  <Show when={!goal().persistent?.reviewing && goal().reason}>
                    {(reason) => (
                      <text fg={theme.textMuted} maxHeight={3} truncate>
                        {line(reason())}
                      </text>
                    )}
                  </Show>
                  <Show when={!goal().persistent?.reviewing && goal().persistent?.next}>
                    {(next) => (
                      <text fg={theme.accent} maxHeight={2} truncate>
                        {t("次に ", "Next  ")}
                        {line(next())}
                      </text>
                    )}
                  </Show>
                  <text fg={theme.textMuted} marginTop={1}>
                    {t("継続 ", "Rounds ")}
                    {goal().rounds}/{goal().maxRounds}
                    {compact() ? "\n" : " · "}
                    {t("期限 ", "Until ")}
                    {new Date(goal().persistent!.deadline).toLocaleString(language.current(), {
                      month: "short",
                      day: "numeric",
                      hour: "2-digit",
                      minute: "2-digit",
                    })}
                  </text>
                  <text fg={theme.textMuted}>
                    {compact()
                      ? t(
                          `費用 ${money(goal().spent)} / ${money(goal().budget)}\nうち判定 ${money(goal().judgeCost)}`,
                          `Cost ${money(goal().spent)} / ${money(goal().budget)}\nReviews ${money(goal().judgeCost)}`,
                        )
                      : costLine(goal(), language.current())}
                  </text>
                  <Show when={goal().note}>
                    <text fg={theme.warning} maxHeight={2} truncate>
                      {goal().note}
                    </text>
                  </Show>
                  <Show
                    when={
                      goal().status === "paused" &&
                      PersistentCommand.atCeiling(goal()) &&
                      !goal().reason?.includes("/persistent clear")
                    }
                  >
                    <text fg={theme.warning}>{PersistentCommand.ceilingReason(language.current())}</text>
                  </Show>
                </box>
              )}
            </Show>
          </box>
        }
        renderFilter={false}
        options={options()}
        onSelect={(option) => {
          dialog.clear()
          control(option.value)
        }}
      />
    ))
  }

  useBindings(() => ({
    commands: [
      {
        namespace: "palette",
        name: "prompt.persistent",
        title: t("Persistent · 完了まで作業を続ける", "Persistent · keep working until verified"),
        slashName: "persistent",
        category: "Session",
        hidden: !available() || props.disabled(),
        run: () => {
          dialog.clear()
          if (open() || armed()) return panel()
          arm()
        },
      },
    ],
  }))

  // true = handled locally, false = leave the draft intact, string = deliver
  // through the usual command path (including attachments and recovery).
  function prepare(text: string): string | boolean {
    if (available() && task()?.status === "active" && PersistentCommand.pauseRequested(text)) return "/persistent pause"
    const explicit = /^\/persistent(?:\s+|$)/.exec(text.trimStart())
    const implicit = armed() && !text.trimStart().startsWith("/")
    if (!explicit && !implicit) return text
    if (!available()) {
      if (command() && !implicit) return text
      return warn(t("このサーバーでは Persistent が使えません。", "Persistent mode is unavailable on this server."))
    }
    const args = explicit ? text.trimStart().slice(explicit[0].length).trim() : `-- ${text}`
    if (!args) {
      if (!open() && !armed()) return arm()
      panel()
      return true
    }
    if (/^on$/i.test(args)) return arm()
    const parsed = PersistentCommand.parse(args, language.current())
    if (parsed.type === "invalid") return warn(parsed.reason)
    if (parsed.type === "show") {
      panel()
      return true
    }
    if (armed() && (parsed.type === "pause" || parsed.type === "clear")) {
      setArmed(false)
      return true
    }
    if (parsed.type !== "set" && !task())
      return warn(t("継続中の依頼はありません。", "No Persistent task in this session."))
    const current = task()
    if (parsed.type === "resume" && current && PersistentCommand.atCeiling(current))
      return warn(PersistentCommand.ceilingReason(language.current()))
    if (parsed.type === "set" && props.goal() && props.goal()?.status !== "complete")
      return warn(
        t("依頼が残っています。追加指示はそのまま入力できます。", "A task is open. Send changes as a normal message."),
      )
    if ((parsed.type === "set" || parsed.type === "resume") && props.looping()) return warn(loopNotice())
    if ((parsed.type === "set" || parsed.type === "resume") && props.busy())
      return warn(t("今の処理が終わってから開始してください。", "Wait for the current turn to finish."))
    return `/persistent ${args}`
  }

  function Launcher() {
    return (
      <Show when={available() && !show() && !props.disabled()}>
        <text
          fg={theme.textMuted}
          selectable={false}
          flexShrink={0}
          onMouseUp={(e) => {
            if (e.button !== 0) return
            e.stopPropagation()
            panel()
          }}
        >
          {dimensions().width < 74 ? "∞" : "∞ /persistent"}
        </text>
      </Show>
    )
  }

  function Status() {
    const [now, setNow] = createSignal(Date.now())
    createEffect(() => {
      if (task()?.status !== "active") return
      setNow(Date.now())
      const timer = setInterval(() => setNow(Date.now()), 1000)
      onCleanup(() => clearInterval(timer))
    })
    const time = (compact = false) => {
      const mode = task()?.persistent
      if (!mode || task()?.status !== "active") return ""
      if (mode.wakeAt)
        return `${compact ? t("次回", "next") : t("次回まで", "next in")} ${Loop.countdown(mode.wakeAt - now())}`
      return `${t("残り", "left")} ${Loop.countdown(mode.deadline - now())}`
    }
    const action = (goal: GoalInfo | undefined) => {
      if (goal?.status !== "paused") return t("一時停止", "Pause")
      return PersistentCommand.atCeiling(goal) ? t("詳細 ›", "Details ›") : t("再開 ›", "Resume ›")
    }
    const usage = (goal: GoalInfo) => `${money(goal.spent)}/${money(goal.budget)}`
    const fullUsage = (goal: GoalInfo) =>
      [`${goal.rounds}/${goal.maxRounds}`, usage(goal), time()].filter(Boolean).join(" · ")
    // Keep amounts and times intact, including custom limits and double-width text.
    const availableWidth = () => dimensions().width - 9
    const short = () => {
      const goal = task()
      if (armed() || !goal) return dimensions().width < 80
      const state = persistentStatus(goal, language.current())
      return Bun.stringWidth(`∞ Persistent ${state} ${fullUsage(goal)}  ${action(goal)}`) > availableWidth()
    }
    const compactUsage = (goal: GoalInfo) => {
      const totals = `${goal.rounds}/${goal.maxRounds} ${usage(goal)}`
      const clock = time(true)
      if (!clock) return totals
      const row = `${totals}  ${clock}`
      return Bun.stringWidth(row) <= availableWidth() ? row : `${totals}\n${clock}`
    }
    const detail = () => {
      const goal = task()
      if (!goal || armed())
        return short()
          ? t("次の依頼のみ。追加料金に注意", "Next task only. May cost extra.")
          : t(`次の依頼のみ。${limits()}。追加料金に注意`, `Next task only · ${limits()} · May cost extra`)
      if (goal.status === "paused") return goal.reason ?? goal.objective
      if (goal.persistent?.reviewing) return t("依頼と結果を照合しています", "Checking the result")
      if (goal.persistent?.next) return t("次に ", "Next  ") + goal.persistent.next
      return goal.objective
    }
    return (
      <Show when={show()}>
        <box
          paddingBottom={1}
          flexShrink={0}
          onMouseUp={(event) => {
            if (event.button !== 0 || props.disabled()) return
            event.stopPropagation()
            panel()
          }}
        >
          <box flexDirection="row" gap={1}>
            <text fg={task()?.status === "paused" ? theme.warning : theme.primary} flexShrink={0}>
              <b>∞ Persistent</b> {armed() ? t("入力待ち", "Ready") : persistentStatus(task(), language.current())}
            </text>
            <Show when={!short() && !armed() && task()}>
              {(goal) => (
                <text fg={theme.textMuted} wrapMode="none" truncate flexShrink={1}>
                  {fullUsage(goal())}
                </text>
              )}
            </Show>
            <box flexGrow={1} />
            <text
              fg={theme.accent}
              flexShrink={0}
              selectable={false}
              onMouseUp={(event) => {
                if (event.button !== 0 || props.disabled()) return
                event.stopPropagation()
                if (armed()) setArmed(false)
                else if (task()?.status === "active") control("pause")
                else panel()
              }}
            >
              {armed() ? (short() ? t("解除", "Off") : "/persistent off") : action(task())}
            </text>
          </box>
          <Show when={short() && armed()}>
            <text fg={theme.textMuted} wrapMode="word">
              {limits()}
            </text>
          </Show>
          <Show when={short() && !armed() && task()}>
            {(goal) => (
              <text fg={theme.textMuted} wrapMode="word">
                {compactUsage(goal())}
              </text>
            )}
          </Show>
          <text fg={theme.textMuted} wrapMode={armed() ? "word" : "none"} truncate={!armed()}>
            {detail().replace(/\s+/g, " ")}
          </text>
        </box>
      </Show>
    )
  }

  return { prepare, armed, disarm: () => setArmed(false), Status, Launcher }
}
