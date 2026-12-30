/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { PersistentCommand } from "@sente-ai/core/session/persistent"
import { TextareaRenderable } from "@opentui/core"
import { testRender, useRenderer } from "@opentui/solid"
import { createDefaultOpenTuiKeymap } from "@opentui/keymap/opentui"
import { onCleanup } from "solid-js"
import type { Model } from "@sente-ai/sdk/v2"
import path from "node:path"
import { ArgsProvider } from "../../../src/context/args"
import { KVProvider } from "../../../src/context/kv"
import { ProjectProvider } from "../../../src/context/project"
import { SDKProvider } from "../../../src/context/sdk"
import { SyncProvider, useSync } from "../../../src/context/sync"
import { LocalProvider, useLocal } from "../../../src/context/local"
import { PermissionProvider } from "../../../src/context/permission"
import { ExitProvider } from "../../../src/context/exit"
import { ThemeProvider } from "../../../src/context/theme"
import { RouteProvider } from "../../../src/context/route"
import { ToastProvider, useToast } from "../../../src/ui/toast"
import { DialogProvider, useDialog } from "../../../src/ui/dialog"
import { Prompt, type PromptRef } from "../../../src/component/prompt"
import { readGoal } from "../../../src/util/goal"
import { DataProvider } from "../../../src/context/data"
import { EditorContextProvider } from "../../../src/context/editor"
import { LocationProvider } from "../../../src/context/location"
import { LoopProvider, useLoop } from "../../../src/context/loop"
import { PromptHistoryProvider } from "../../../src/prompt/history"
import { PromptStashProvider } from "../../../src/prompt/stash"
import { FrecencyProvider } from "../../../src/prompt/frecency"
import { TuiConfigProvider } from "../../../src/config"
import { OpencodeKeymapProvider, registerOpencodeKeymap } from "../../../src/keymap"
import { createTuiResolvedConfig } from "../../fixture/tui-runtime"
import { TestTuiContexts } from "../../fixture/tui-environment"
import { createFetch, createEventSource, directory, json } from "../../fixture/tui-sdk"
import { tmpdir } from "../../fixture/fixture"

// 入力欄で /loop を打ったときの受け付け・状態表示・費用確認の受け取りを、本物の Prompt と LoopProvider で確かめる。

async function wait(fn: () => boolean, timeout = 3000) {
  const start = Date.now()
  while (!fn()) {
    if (Date.now() - start > timeout) throw new Error("timed out waiting for condition")
    await Bun.sleep(10)
  }
}

function model(id: string): Model {
  return {
    id,
    providerID: "teai",
    name: id,
    api: { id, url: "https://example.test", npm: "@ai-sdk/openai-compatible" },
    capabilities: {
      temperature: true,
      reasoning: true,
      attachment: true,
      toolcall: true,
      interleaved: false,
      input: { text: true, image: false, audio: false, video: false, pdf: false },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
    },
    cost: { input: 1, output: 1, cache: { read: 0, write: 0 } },
    limit: { context: 100000, output: 8000 },
    status: "active",
    release_date: "2026-09-10",
    options: {},
    headers: {},
  }
}

const sessionID = "ses_loop_test"

async function setup(width = 120, language = "ja", template = PersistentCommand.template({})) {
  const tmp = await tmpdir()
  await Bun.write(path.join(tmp.path, "kv.json"), JSON.stringify({ language }))
  await Bun.write(path.join(tmp.path, "model.json"), JSON.stringify({ recent: [{ providerID: "teai", modelID: "auto" }] }))
  const provider = { id: "teai", name: "teai", env: [], models: { auto: model("auto") } }
  const prompts: Array<{ at: number; text: string; messageID?: string }> = []
  const aborts: string[] = []
  // 本物のサーバーと同じく、prompt の応答は生成が終わるまで返さない(hold=true の間)
  const server = { hold: false, release: [] as (() => void)[], history: [] as unknown[], historyRequests: 0, bodies: [] as any[] }
  const base = createFetch((url) => {
    if (url.pathname === "/config/providers") return json({ providers: [provider], default: { teai: "auto" } })
    if (url.pathname === "/provider") return json({ all: [provider], default: { teai: "auto" }, connected: ["teai"] })
    if (url.pathname === "/agent") return json([{ name: "build", mode: "primary", native: true, options: {}, permission: [] }])
    if (url.pathname === "/command")
      return json([
        { name: "review", description: "Review", hints: [], template: "" },
        {
          name: "persistent",
          description: PersistentCommand.DESCRIPTION,
          hints: ["$ARGUMENTS"],
          template,
        },
      ])
    return undefined
  })
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : undefined
    const url = new URL(request ? request.url : String(input))
    const method = request ? request.method : init?.method
    if (method === "POST" && url.pathname === `/session/${sessionID}/message`) {
      const body = request ? await request.clone().json() : JSON.parse(String(init?.body))
      prompts.push({ at: Date.now(), text: body.parts.find((part: { type: string }) => part.type === "text")?.text, messageID: body.messageID })
      server.bodies.push(body)
      if (server.hold) await new Promise<void>((resolve) => server.release.push(resolve))
      return json({})
    }
    if (method === "POST" && url.pathname === `/session/${sessionID}/command`) {
      const body = request ? await request.clone().json() : JSON.parse(String(init?.body))
      prompts.push({ at: Date.now(), text: `/${body.command} ${body.arguments ?? ""}`.trim(), messageID: body.messageID })
      server.bodies.push(body)
      if (server.hold) await new Promise<void>((resolve) => server.release.push(resolve))
      return json({})
    }
    if ((method ?? "GET") === "GET" && url.pathname === `/session/${sessionID}/message`) {
      server.historyRequests++
      return json(server.history)
    }
    if (method === "POST" && url.pathname === `/session/${sessionID}/abort`) {
      aborts.push(sessionID)
      return json(true)
    }
    return base.fetch(input as RequestInfo, init)
  }) as typeof globalThis.fetch
  const events = createEventSource()
  let prompt!: PromptRef
  let ctx!: { dialog: ReturnType<typeof useDialog>; loop: ReturnType<typeof useLoop>; sync: ReturnType<typeof useSync>; local: ReturnType<typeof useLocal>; toast: ReturnType<typeof useToast> }
  function Probe() {
    ctx = { dialog: useDialog(), loop: useLoop(), sync: useSync(), local: useLocal(), toast: useToast() }
    return null
  }
  function Harness() {
    const renderer = useRenderer()
    const keymap = createDefaultOpenTuiKeymap(renderer)
    const config = createTuiResolvedConfig({})
    onCleanup(registerOpencodeKeymap(keymap, renderer, config))
    return (
      <TestTuiContexts paths={{ state: tmp.path, home: tmp.path }}>
        <ArgsProvider>
          <OpencodeKeymapProvider keymap={keymap}>
            <TuiConfigProvider config={config}>
              <KVProvider>
                <ThemeProvider mode="dark">
                  <ToastProvider>
                    <SDKProvider url="http://test" directory={directory} fetch={fetch} events={events.source}>
                      <PermissionProvider>
                        <ProjectProvider>
                          <ExitProvider exit={() => {}}>
                            <SyncProvider>
                              <RouteProvider>
                                <LocalProvider>
                                  <LoopProvider>
                                  <DialogProvider>
                                    <DataProvider>
                                      <PromptStashProvider>
                                        <FrecencyProvider>
                                          <PromptHistoryProvider>
                                            <EditorContextProvider integration={{}}>
                                              <LocationProvider>
                                                <Probe />
                                                <Prompt sessionID={sessionID} ref={(value) => value && (prompt = value)} />
                                              </LocationProvider>
                                            </EditorContextProvider>
                                          </PromptHistoryProvider>
                                        </FrecencyProvider>
                                      </PromptStashProvider>
                                    </DataProvider>
                                  </DialogProvider>
                                  </LoopProvider>
                                </LocalProvider>
                              </RouteProvider>
                            </SyncProvider>
                          </ExitProvider>
                        </ProjectProvider>
                      </PermissionProvider>
                    </SDKProvider>
                  </ToastProvider>
                </ThemeProvider>
              </KVProvider>
            </TuiConfigProvider>
          </OpencodeKeymapProvider>
        </ArgsProvider>
      </TestTuiContexts>
    )
  }
  const app = await testRender(() => <Harness />, { width, height: 24 })
  await wait(() => !!ctx && ctx.local.model.ready && ctx.sync.status === "complete")
  prompt.focus()
  await wait(() => app.renderer.currentFocusedEditor instanceof TextareaRenderable)
  const submit = async (input: string) => {
    prompt.set({ input, parts: [] })
    await app.renderOnce()
    await prompt.submit()
    await app.renderOnce()
  }
  const emit = (payload: { type: string; properties: Record<string, unknown> }) =>
    events.emit({ directory, payload: { id: `evt_${Math.random()}`, ...payload } } as never)
  const teardown = async () => {
    ctx.loop.stop("all")
    prompt.reset()
    app.renderer.destroy()
    await tmp[Symbol.asyncDispose]()
  }
  const finishRun = () => server.release.splice(0).forEach((resolve) => resolve())
  return { app, ctx, prompts, aborts, server, finishRun, submit, emit, teardown, prompt: () => prompt }
}

test("persistent is opt-in, applies to one plain request and never treats that request as a control", async () => {
  const s = await setup(80)
  try {
    await s.app.renderOnce()
    expect(s.app.captureCharFrame()).toContain("/persistent")
    s.prompt().set({ input: "/persistent", parts: [] })
    await s.app.renderOnce()
    s.app.mockInput.pressEnter()
    await wait(() => s.prompt().current.input === "")
    await s.app.renderOnce()
    expect(s.app.captureCharFrame()).toContain("次の依頼のみ")
    expect(s.prompts).toEqual([])
    await s.submit("/persistent off")
    expect(s.app.captureCharFrame()).not.toContain("次の依頼のみ")
    await s.submit("/persistent on")
    await s.submit("clear")
    await wait(() => s.prompts.length > 0)
    expect(s.prompts[0].text).toBe("/persistent -- clear")
    await s.submit("just a question")
    await wait(() => s.prompts.length === 2)
    expect(s.prompts[1].text).toBe("just a question")
    expect(s.server.bodies[1].command).toBeUndefined()
    await s.submit("/persistent --for 0h task")
    expect(s.prompt().current.input).toContain("--for 0h task")
    expect(s.ctx.toast.currentToast?.message).toContain("--for")
    expect(s.prompts).toHaveLength(2)
    await s.submit("/persistent --for 1h fix\nboth menus")
    await wait(() => s.prompts.length === 3)
    expect(s.prompts[2].text).toBe("/persistent --for 1h fix\nboth menus")
  } finally {
    await s.teardown()
  }
})

test.each([40, 72, 80])("persistent previews server limits and usage before sending at %i columns", async (width) => {
  const custom = { SENTE_GOAL_BUDGET_USD: "10", SENTE_GOAL_MAX_ROUNDS: "50" }
  for (const language of ["ja", "en"]) {
    for (const template of [PersistentCommand.template({}), PersistentCommand.template(custom), "$ARGUMENTS"]) {
      const s = await setup(width, language, template)
      try {
        await s.app.renderOnce()
        s.prompt().set({ input: "/persistent", parts: [] })
        await s.app.renderOnce()
        s.app.mockInput.pressEnter()
        await wait(() => s.prompt().current.input === "")
        await s.app.renderOnce()
        const frame = s.app.captureCharFrame()
        const ja = language === "ja"
        expect(frame).toContain(ja ? "追加料金に注意" : "May cost extra")
        expect(s.prompts).toHaveLength(0)
        if (template === "$ARGUMENTS") {
          expect(frame).toContain(ja ? "接続先の設定" : "depend on the server")
          expect(frame).not.toContain("$3")
          continue
        }
        const configured = template === PersistentCommand.template(custom)
        expect(frame).toContain(ja ? "24時間" : "24h")
        expect(frame).toContain(configured ? "$10" : "$3")
        expect(frame).toContain((configured ? "50" : "20") + (ja ? "回" : " rounds"))
      } finally {
        await s.teardown()
      }
    }
  }
})

test.each([40, 72, 80, 120])("persistent progress, controls and steering at %i columns", async (width) => {
  const s = await setup(width, "en")
  try {
    const goal = {
      id: "goal-test",
      objective: "Verify both menus",
      status: "active",
      rounds: 2,
      maxRounds: 10,
      budget: 3,
      spent: 0.21,
      judgeCost: 0.01,
      reason: "Mobile missing",
      persistent: { deadline: Date.now() + 43_200_000, next: "Test mobile" },
    }
    const update = (info: typeof goal) =>
      s.emit({
        type: "session.updated",
        properties: {
          info: { id: sessionID, title: "Menu", directory, time: { created: 1, updated: 1 }, metadata: { goal: info } },
        },
      })
    update(goal)
    await wait(() => Boolean(s.ctx.sync.session.get(sessionID)?.metadata?.goal))
    await s.app.renderOnce()
    const frame = s.app.captureCharFrame()
    expect(frame).toContain("Persistent")
    expect(frame).toContain("Running")
    expect(frame).toContain("Pause")
    expect(frame).toContain("Test mobile")
    const checking = { ...goal, persistent: { ...goal.persistent, reviewing: true } }
    update(checking)
    await wait(() => readGoal(s.ctx.sync.session.get(sessionID)?.metadata)?.persistent?.reviewing === true)
    await s.app.renderOnce()
    expect(s.app.captureCharFrame()).toContain("Reviewing")
    expect(s.app.captureCharFrame()).toContain("Checking the result")
    expect(s.app.captureCharFrame()).toContain("$0.21/$3.00")
    expect(s.app.captureCharFrame()).toMatch(/left \d{2}:\d{2}:\d{2}/)
    expect(s.app.captureCharFrame()).toContain("Pause")
    expect(s.app.captureCharFrame()).not.toContain("Test mobile")
    await s.submit("also check tablets")
    await wait(() => s.prompts.length === 1)
    expect(s.prompts[0].text).toBe("also check tablets")
    await s.submit("/persistent status")
    await wait(() => s.ctx.dialog.stack.length === 1)
    await s.app.renderOnce()
    expect(s.app.captureCharFrame()).toContain("Verify both menus")
    expect(s.app.captureCharFrame()).not.toContain("Mobile missing")
    expect(s.app.captureCharFrame()).not.toContain("Test mobile")
    expect(s.app.captureCharFrame()).toContain("$3.00")
    expect(s.app.captureCharFrame()).toContain("$0.01")
    expect(s.prompts).toHaveLength(1)
    s.app.mockInput.pressEnter()
    await wait(() => s.prompts.length === 2)
    expect(s.prompts[1].text).toBe("/persistent pause")
    update({ ...goal, status: "paused", reason: "Needs approval" })
    await wait(() => s.ctx.toast.currentToast?.message.includes("Needs approval") === true)
    const result = assistant("msg_2", "msg_1", 0.21)
    result.tokens.input = 97_000
    s.emit({ type: "message.updated", properties: { sessionID, info: user("msg_1") } })
    s.emit({ type: "message.updated", properties: { sessionID, info: result } })
    await wait(() => s.ctx.sync.data.message[sessionID]?.some((item) => item.id === result.id) ?? false)
    await s.app.renderOnce()
    expect(s.app.captureCharFrame()).toContain("Resume")
    // This harness mounts Prompt without the app's palette key binding.
    expect(s.app.captureCharFrame()).toContain(" commands")
    if (width === 40) expect(s.app.captureCharFrame()).not.toMatch(/turn \$|今回 ¥/)
    if (width === 120) expect(s.app.captureCharFrame()).toMatch(/turn \$0\.21 \/ today \$|今回 ¥[\d,]+ \/ 今日 ¥/)
    await s.submit("/persistent resume")
    await wait(() => s.prompts.length === 3)
    expect(s.prompts[2].text).toBe("/persistent resume")
    update({ ...goal, status: "active", reason: "" })
    await wait(() => readGoal(s.ctx.sync.session.get(sessionID)?.metadata)?.status === "active")
    expect(s.ctx.toast.currentToast?.message ?? "").not.toContain("Needs approval")
    update({ ...goal, status: "paused", rounds: 200, maxRounds: 200 })
    await wait(() => readGoal(s.ctx.sync.session.get(sessionID)?.metadata)?.rounds === 200)
    await s.app.renderOnce()
    expect(s.app.captureCharFrame()).toContain("Details")
    await s.submit("/persistent resume")
    expect(s.ctx.toast.currentToast?.message).toContain("200-round ceiling")
    expect(s.prompts).toHaveLength(3)
  } finally {
    await s.teardown()
  }
})

test("persistent stop, extending a limit and clearing the task are distinct from regular prompts", async () => {
  const s = await setup(80, "en")
  try {
    const goal = {
      id: "test",
      objective: "review export",
      status: "active",
      spent: 1,
      budget: 1,
      persistent: { deadline: Date.now() + 120_000 },
    }
    const update = (value?: typeof goal) =>
      s.emit({
        type: "session.updated",
        properties: {
          info: {
            id: sessionID,
            title: "Export",
            directory,
            time: { created: 1, updated: 1 },
            metadata: { goal: value },
          },
        },
      })
    update(goal)
    await wait(() => s.ctx.sync.session.get(sessionID)?.metadata?.goal !== undefined)
    await s.submit("止めて。")
    await wait(() => s.prompts.length === 1)
    expect(s.prompts[0].text).toBe("/persistent pause")
    update({ ...goal, status: "paused" })
    await wait(() => s.ctx.toast.currentToast?.message.includes("Goal paused") === true)
    await s.submit("/persistent status")
    await wait(() => s.ctx.dialog.stack.length === 1)
    await s.app.renderOnce()
    expect(s.app.captureCharFrame()).toContain("Set limits")
    s.app.mockInput.pressEnter()
    await wait(() => s.prompt().current.input === "/persistent resume --budget ")
    expect(s.prompts).toHaveLength(1)
    s.ctx.toast.show({ message: "Another notification", variant: "info" })
    update()
    await wait(() => s.ctx.sync.session.get(sessionID)?.metadata?.goal === undefined)
    await s.app.renderOnce()
    expect(s.ctx.toast.currentToast?.message).toBe("Another notification")
    expect(s.app.captureCharFrame()).not.toContain("Resume ›")
  } finally {
    await s.teardown()
  }
})

test("persistent does not become a nested or overlapping timer", async () => {
  const s = await setup()
  try {
    await s.submit("/loop 1m /persistent --budget 1 do this")
    expect(s.ctx.loop.list()).toHaveLength(0)
    await s.submit("/loop 1m check the build")
    expect(s.ctx.loop.list()).toHaveLength(1)
    await s.submit("/persistent check another build")
    expect(s.prompts).toHaveLength(0)
    expect(s.prompt().current.input).toBe("/persistent check another build")
    expect(s.ctx.toast.currentToast?.message).toContain("/loop")
  } finally {
    await s.teardown()
  }
})

test("/loop is handled locally: registers, clears the input, shows the footer and sends ~5s later", async () => {
  const s = await setup()
  try {
    const startedAt = Date.now()
    await s.submit("/loop 1m 今の時刻を一言で")
    expect(s.prompt().current.input).toBe("")
    expect(s.prompts).toEqual([])
    const items = s.ctx.loop.list(sessionID)
    expect(items.map((item) => [item.prompt, item.interval, item.target.model.modelID, item.budget])).toEqual([
      ["今の時刻を一言で", 60_000, "auto", 1],
    ])
    expect(s.ctx.toast.currentToast?.message).toContain("約5秒後")
    expect(s.ctx.toast.currentToast?.message).toContain("teai/auto で固定")
    await s.app.renderOnce()
    expect(s.app.captureCharFrame()).toContain("ループ 1件")
    // 自分の入力欄クリアで待たされない: 静穏 5 秒 + tick 1 秒以内に1回目が届く
    await wait(() => s.prompts.length > 0, 8000)
    const elapsed = s.prompts[0].at - startedAt
    expect(elapsed).toBeGreaterThanOrEqual(4500)
    expect(elapsed).toBeLessThan(7000)
    expect(s.prompts[0].text).toBe("今の時刻を一言で")
  } finally {
    await s.teardown()
  }
}, 20_000)

test("/loop rejects local screen commands but accepts other '/' prompts; stop without target clears this session", async () => {
  const s = await setup()
  try {
    await s.submit("/loop 1m /mode max")
    expect(s.ctx.toast.currentToast?.message).toContain("手元の画面操作")
    expect(s.prompt().current.input).toBe("/loop 1m /mode max")
    expect(s.ctx.loop.list()).toEqual([])
    await s.submit("/loop 5分ごとに /usr を確認")
    await s.submit("/loop 1m --max 1000000 /review")
    expect(s.ctx.toast.currentToast?.message).toContain("回数は最大1000回")
    expect(s.ctx.loop.list().map((item) => item.prompt)).toEqual(["/usr を確認", "/review"])
    s.ctx.loop.stop("all")
    await s.submit("/loop 5m git log --max 5")
    expect(s.ctx.toast.currentToast?.message).toContain("回数5回(--max)")
    expect(s.ctx.toast.currentToast?.message).toContain("-- の後に書いて")
    expect(s.ctx.toast.currentToast?.message).toContain("上限$1.00(約¥150)")
    s.ctx.loop.stop("all")
    await s.submit("/loop 2日間 毎日の確認")
    expect(s.ctx.toast.currentToast?.message).toContain("間隔を読み取れませんでした")
    await s.submit("/loop 5m")
    expect(s.ctx.toast.currentToast?.message).toContain("5分")
    await s.submit("/loop 1m 確認")
    expect(s.ctx.loop.list().length).toBe(1)
    await s.submit("/loop stop")
    expect(s.ctx.loop.list()).toEqual([])
  } finally {
    await s.teardown()
  }
})

test("cost approval events pause the loop and resume it automatically once approved", async () => {
  const s = await setup()
  try {
    await s.submit("/loop 1m 状況確認")
    const item = s.ctx.loop.list()[0]
    s.emit({
      type: "permission.asked",
      properties: { id: "per_cost", sessionID, permission: "request_cost", patterns: ["teai/auto"], metadata: {}, always: [] },
    })
    await wait(() => item.state === "paused", 3000)
    expect(item.pauseReason).toBe("cost")
    expect(s.ctx.toast.currentToast?.message).toContain("先に画面の確認で承認すると自動で再開")
    await s.app.renderOnce()
    expect(s.app.captureCharFrame()).toContain("費用確認で停止中")
    await s.submit("/loop resume")
    expect(s.ctx.toast.currentToast?.message).toContain("承認待ちです")
    expect(item.state).toBe("paused")
    s.emit({ type: "permission.replied", properties: { sessionID, requestID: "per_cost", reply: "once" } })
    await wait(() => item.state === "active", 3000)
    expect(s.ctx.toast.currentToast?.message).toContain("再開しました")
  } finally {
    await s.teardown()
  }
})

test("/loop list opens the list (renders under the dialog layer) and resumes from the action menu", async () => {
  const s = await setup()
  try {
    await s.submit("/loop 1m 状況確認")
    const item = s.ctx.loop.list()[0]
    s.emit({
      type: "permission.asked",
      properties: { id: "per_cost2", sessionID, permission: "request_cost", patterns: [], metadata: {}, always: [] },
    })
    await wait(() => item.state === "paused", 3000)
    s.emit({ type: "permission.replied", properties: { sessionID, requestID: "per_cost2", reply: "reject" } })
    await wait(() => !s.ctx.sync.data.permission[sessionID]?.length, 3000)
    // `/loop` 単体は補完から app コマンドで開く(本体のみ)。ここでは同じダイアログを開く `/loop list` を使う
    await s.submit("/loop list")
    await Bun.sleep(20)
    await s.app.renderOnce()
    const frame = s.app.captureCharFrame()
    expect(frame).toContain("ループ(このセッション内の繰り返し)")
    expect(frame).toContain("状況確認")
    expect(frame).toContain("1mごと")
    expect(frame).toContain("費用確認")
    // 選ぶと操作メニュー(止める / 再開する / 戻る)
    s.app.mockInput.pressEnter()
    await Bun.sleep(50)
    await s.app.renderOnce()
    expect(s.app.captureCharFrame()).toContain("ループ 1 を止めますか?")
    s.app.mockInput.pressArrow("down")
    await Bun.sleep(20)
    s.app.mockInput.pressEnter()
    await wait(() => item.state === "active", 3000)
    expect(s.ctx.dialog.stack.length).toBe(0)
  } finally {
    await s.teardown()
  }
})

const user = (id: string) => ({ id, sessionID, role: "user", time: { created: Date.now() }, agent: "build", model: { providerID: "teai", modelID: "auto" } })
const textPart = (messageID: string, text: string, synthetic: boolean) => ({ id: `prt_${messageID}`, sessionID, messageID, type: "text", text, synthetic })

const assistant = (id: string, parentID: string, cost: number) => ({
  id,
  sessionID,
  role: "assistant",
  cost,
  parentID,
  time: { created: Date.now() },
  modelID: "auto",
  providerID: "teai",
  mode: "build",
  agent: "build",
  path: { cwd: "/", root: "/" },
  tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
})

test("loop budget counts the replies in the loop's own run (message.updated events)", async () => {
  const s = await setup()
  try {
    s.server.hold = true
    await s.submit("/loop 1m --budget 0.05 状況確認")
    const item = s.ctx.loop.list()[0]
    await wait(() => s.prompts.length > 0, 8000)
    const loopMessage = s.prompts[0].messageID!
    expect(loopMessage).toStartWith("msg_")
    // サーバーはループのメッセージを作成順に送る
    s.emit({ type: "message.updated", properties: { sessionID, info: user(loopMessage) } })
    s.emit({ type: "message.part.updated", properties: { sessionID, time: Date.now(), part: textPart(loopMessage, "状況確認", false) } })
    await Bun.sleep(1200)
    expect(s.ctx.loop.list().length).toBe(1)
    // ループの回への応答(費用 $0.08)で、生成中に上限を超える → ループの回だけなので会話を中断して終わる
    s.emit({ type: "message.updated", properties: { sessionID, info: assistant("msg_loop_reply", loopMessage, 0.08) } })
    await wait(() => s.ctx.loop.list().length === 0, 4000)
    expect(item.spent).toBeCloseTo(0.08)
    await wait(() => s.aborts.length === 1, 2000)
    expect(s.ctx.toast.currentToast?.message).toContain("中断して終了")
    expect(s.ctx.toast.currentToast?.message).toContain("途中のまま")
    s.finishRun()
  } finally {
    await s.teardown()
  }
}, 20_000)

test("a user request during a loop run is never interrupted: the loop ends alone", async () => {
  const s = await setup()
  try {
    s.server.hold = true
    await s.submit("/loop 1m --budget 0.05 状況確認")
    await wait(() => s.prompts.length > 0, 8000)
    const loopMessage = s.prompts[0].messageID!
    // 回の最中に本人が別の端末から同じ会話へ依頼(synthetic でないパーツで本人と分かる)
    s.emit({ type: "message.updated", properties: { sessionID, info: user("msg_user_mid") } })
    s.emit({ type: "message.part.updated", properties: { sessionID, time: Date.now(), part: textPart("msg_user_mid", "1+1は?", false) } })
    s.emit({ type: "message.updated", properties: { sessionID, info: assistant("msg_user_reply", "msg_user_mid", 2) } })
    await Bun.sleep(1500)
    expect(s.ctx.loop.list().length).toBe(1)
    // 本人の依頼より前に届いたループの応答で上限を超えた → 会話は止めずにループだけ終える
    s.emit({ type: "message.updated", properties: { sessionID, info: assistant("msg_loop_reply2", loopMessage, 0.08) } })
    await Bun.sleep(1500)
    expect(s.ctx.loop.list().length).toBe(1)
    expect(s.aborts).toEqual([])
    s.finishRun()
    await wait(() => s.ctx.loop.list().length === 1, 2000)
    await Bun.sleep(500)
    expect(s.aborts).toEqual([])
    expect(s.ctx.loop.list()[0].spent).toBe(0)
  } finally {
    await s.teardown()
  }
}, 20_000)

test("a request typed into the input during a loop run is sent with an ID and never interrupted", async () => {
  const s = await setup()
  try {
    s.server.hold = true
    await s.submit("/loop 1m --budget 0.05 状況確認")
    await wait(() => s.prompts.length > 0, 8000)
    const loopMessage = s.prompts[0].messageID!
    s.emit({ type: "message.updated", properties: { sessionID, info: user(loopMessage) } })
    s.emit({ type: "message.updated", properties: { sessionID, info: assistant("msg_loop_step1", loopMessage, 0.01) } })
    // 本人が入力欄から依頼を送る(この画面で ID を決めて送る)
    await s.submit("1+1は?")
    await wait(() => s.prompts.length === 2, 3000)
    const mine = s.prompts[1].messageID!
    expect(mine).toStartWith("msg_")
    expect(mine > loopMessage).toBe(true)
    s.emit({ type: "message.updated", properties: { sessionID, info: user(mine) } })
    s.emit({ type: "message.updated", properties: { sessionID, info: assistant("msg_user_reply_x", mine, 3) } })
    await Bun.sleep(1500)
    expect(s.aborts).toEqual([])
    expect(s.ctx.loop.list().length).toBe(1)
    s.finishRun()
    await Bun.sleep(1500)
    expect(s.ctx.loop.list()[0].spent).toBeCloseTo(0.01)
  } finally {
    await s.teardown()
  }
}, 20_000)

test("a server-added synthetic message (todo follow-up) stays part of the loop's run: budget interrupts, no false notice", async () => {
  const s = await setup()
  try {
    s.server.hold = true
    await s.submit("/loop 1m --budget 0.05 状況確認")
    await wait(() => s.prompts.length > 0, 8000)
    const loopMessage = s.prompts[0].messageID!
    s.emit({ type: "message.updated", properties: { sessionID, info: user(loopMessage) } })
    s.emit({ type: "message.updated", properties: { sessionID, info: assistant("msg_l1", loopMessage, 0.01) } })
    s.emit({ type: "message.updated", properties: { sessionID, info: user("msg_todo_followup") } })
    s.emit({
      type: "message.part.updated",
      properties: { sessionID, time: Date.now(), part: textPart("msg_todo_followup", "Finish or close the open todos.", true) },
    })
    s.emit({ type: "message.updated", properties: { sessionID, info: assistant("msg_l2", "msg_todo_followup", 0.06) } })
    await wait(() => s.ctx.loop.list().length === 0, 4000)
    await wait(() => s.aborts.length === 1, 2000)
    expect(s.ctx.toast.currentToast?.message).toContain("中断して終了")
    expect(s.ctx.toast.currentToast?.message).not.toContain("本人の依頼")
    s.finishRun()
  } finally {
    await s.teardown()
  }
}, 20_000)

test("auto compaction (a compaction part, no synthetic flag) is automatic: budget interrupts, no false notice", async () => {
  const s = await setup()
  try {
    s.server.hold = true
    await s.submit("/loop 1m --budget 0.05 状況確認")
    await wait(() => s.prompts.length > 0, 8000)
    const loopMessage = s.prompts[0].messageID!
    // ループの依頼文には source: "loop" の印が付く(/goal 等が本人の依頼と取り違えないため)
    expect(s.server.bodies[0].parts.find((part: { type: string }) => part.type === "text").metadata).toEqual({ source: "loop" })
    s.emit({ type: "message.updated", properties: { sessionID, info: user(loopMessage) } })
    s.emit({ type: "message.updated", properties: { sessionID, info: user("msg_compaction") } })
    s.emit({
      type: "message.part.updated",
      properties: { sessionID, time: Date.now(), part: { id: "prt_c", sessionID, messageID: "msg_compaction", type: "compaction", auto: true } },
    })
    s.emit({ type: "message.updated", properties: { sessionID, info: assistant("msg_after_compaction", "msg_compaction", 0.06) } })
    await wait(() => s.aborts.length === 1, 4000)
    expect(s.ctx.toast.currentToast?.message).toContain("中断して終了")
    expect(s.ctx.toast.currentToast?.message).not.toContain("本人の依頼")
    s.finishRun()
  } finally {
    await s.teardown()
  }
}, 20_000)

test("a /goal continuation takes over: not counted, not interrupted, reported as an automatic continuation", async () => {
  const s = await setup()
  try {
    s.server.hold = true
    await s.submit("/loop 1m --budget 0.05 状況確認")
    await wait(() => s.prompts.length > 0, 8000)
    const loopMessage = s.prompts[0].messageID!
    s.emit({ type: "message.updated", properties: { sessionID, info: user(loopMessage) } })
    s.emit({ type: "message.updated", properties: { sessionID, info: assistant("msg_l_own", loopMessage, 0.06) } })
    s.emit({ type: "message.updated", properties: { sessionID, info: user("msg_goal_cont") } })
    s.emit({
      type: "message.part.updated",
      properties: { sessionID, time: Date.now(), part: { ...textPart("msg_goal_cont", "Continue the goal.", true), metadata: { source: "goal", goalID: "g1" } } },
    })
    s.emit({ type: "message.updated", properties: { sessionID, info: assistant("msg_goal_reply", "msg_goal_cont", 5) } })
    await wait(() => s.ctx.loop.list().length === 0, 4000)
    await Bun.sleep(300)
    expect(s.aborts).toEqual([])
    expect(s.ctx.toast.currentToast?.message).toContain("/goal などの自動継続")
    s.finishRun()
  } finally {
    await s.teardown()
  }
}, 20_000)

test("a user message whose parts never arrive is re-fetched from the server and classified", async () => {
  const s = await setup()
  try {
    s.server.hold = true
    await s.submit("/loop 1m --budget 0.05 状況確認")
    await wait(() => s.prompts.length > 0, 8000)
    const loopMessage = s.prompts[0].messageID!
    s.server.history = [
      {
        info: user("msg_partless"),
        parts: [{ id: "prt_x", sessionID, messageID: "msg_partless", type: "text", text: "todo", synthetic: true }],
      },
    ]
    s.emit({ type: "message.updated", properties: { sessionID, info: user(loopMessage) } })
    s.emit({ type: "message.updated", properties: { sessionID, info: user("msg_partless") } })
    s.emit({ type: "message.updated", properties: { sessionID, info: assistant("msg_after_partless", "msg_partless", 0.06) } })
    // パーツのイベントは来ない → 取り直しで自動と分かり、待ち時間(10秒)を待たずに中断
    await wait(() => s.aborts.length === 1, 5000)
    expect(s.server.historyRequests).toBeGreaterThanOrEqual(1)
    s.finishRun()
  } finally {
    await s.teardown()
  }
}, 20_000)

test("a command loop (/review) is sent with its ID, and its replay after auto compaction is not mistaken for the user", async () => {
  const s = await setup()
  try {
    s.server.hold = true
    await s.submit("/loop 1m --budget 0.05 /review")
    await wait(() => s.prompts.length > 0, 8000)
    expect(s.prompts[0].text).toBe("/review")
    const loopMessage = s.prompts[0].messageID!
    expect(loopMessage).toStartWith("msg_")
    // サーバーがテンプレートから作ったパーツ(印なし)
    s.emit({ type: "message.updated", properties: { sessionID, info: user(loopMessage) } })
    s.emit({ type: "message.part.updated", properties: { sessionID, time: Date.now(), part: textPart(loopMessage, "Review the recent changes.", false) } })
    s.emit({ type: "message.updated", properties: { sessionID, info: assistant("msg_r1", loopMessage, 0.01) } })
    // 自動要約 → 元の依頼の複製再送(同じ中身・印なし)
    s.emit({ type: "message.updated", properties: { sessionID, info: user("msg_comp") } })
    s.emit({
      type: "message.part.updated",
      properties: { sessionID, time: Date.now(), part: { id: "prt_comp", sessionID, messageID: "msg_comp", type: "compaction", auto: true } },
    })
    s.emit({ type: "message.updated", properties: { sessionID, info: user("msg_replay") } })
    s.emit({ type: "message.part.updated", properties: { sessionID, time: Date.now(), part: { ...textPart("msg_replay", "Review the recent changes.", false), id: "prt_replay" } } })
    s.emit({ type: "message.updated", properties: { sessionID, info: assistant("msg_r2", "msg_replay", 0.06) } })
    await wait(() => s.aborts.length === 1, 4000)
    expect(s.ctx.toast.currentToast?.message).toContain("中断して終了")
    expect(s.ctx.toast.currentToast?.message).not.toContain("本人の依頼")
    s.finishRun()
  } finally {
    await s.teardown()
  }
}, 20_000)
