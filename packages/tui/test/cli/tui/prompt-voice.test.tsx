/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { KeyEvent, TextareaRenderable } from "@opentui/core"
import { testRender, useRenderer } from "@opentui/solid"
import { createDefaultOpenTuiKeymap } from "@opentui/keymap/opentui"
import { createSignal, onCleanup, Show } from "solid-js"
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
import { DialogAlert } from "../../../src/ui/dialog-alert"
import { Prompt, type PromptRef } from "../../../src/component/prompt"
import { DataProvider } from "../../../src/context/data"
import { EditorContextProvider } from "../../../src/context/editor"
import { LocationProvider } from "../../../src/context/location"
import { PromptHistoryProvider } from "../../../src/prompt/history"
import { PromptStashProvider, usePromptStash } from "../../../src/prompt/stash"
import { FrecencyProvider } from "../../../src/prompt/frecency"
import { TuiConfigProvider } from "../../../src/config"
import { OpencodeKeymapProvider, registerOpencodeKeymap, SENTE_BASE_MODE, useBindings } from "../../../src/keymap"
import { createTuiResolvedConfig } from "../../fixture/tui-runtime"
import { TestTuiContexts } from "../../fixture/tui-environment"
import { createFetch, createEventSource, directory, json } from "../../fixture/tui-sdk"
import { tmpdir } from "../../fixture/fixture"
import { backend } from "../../../src/util/dictation"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { afterEach } from "bun:test"

async function wait(fn: () => boolean, timeout = 2000) {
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
      input: { text: true, image: true, audio: false, video: false, pdf: false },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
    },
    cost: { input: 10, output: 50, cache: { read: 0, write: 0 } },
    limit: { context: 1048576, output: 32768 },
    status: "active",
    release_date: "2026-09-10",
    options: {},
    headers: {},
  }
}

const sessionID = "ses_v_space_test"

async function mount(
  state: string,
  width: number,
  height: number,
  options: { sessionID?: string | null; sessionDelayMs?: number; tui?: Parameters<typeof createTuiResolvedConfig>[0] } = {},
) {
  const promptSessionID = options.sessionID === undefined ? sessionID : (options.sessionID ?? undefined)
  const provider = { id: "teai", name: "teai", env: [], models: { auto: model("auto") } }
  // Every command request is recorded so we can assert which command name fired.
  const commands: string[] = []
  const commandRequests: Array<{ command: string; arguments: string; parts: unknown[]; sessionID: string }> = []
  const createdSessions: string[] = []
  const posts: string[] = []
  const appCalls = { exit: 0, interrupt: 0 }
  const [promptShown, setPromptShown] = createSignal(true)
  let stashList: () => Array<{ input: string }> = () => []
  let toastMessage: () => string = () => ""
  const base = createFetch((url) => {
    if (url.pathname === "/config/providers") return json({ providers: [provider], default: { teai: "auto" } })
    if (url.pathname === "/provider") return json({ all: [provider], default: { teai: "auto" }, connected: ["teai"] })
    if (url.pathname === "/agent")
      return json([{ name: "build", mode: "primary", native: true, options: {}, permission: [] }])
    if (url.pathname === "/command") return json([{ name: "v", description: "Voice input", hints: [], template: "" }])
    return undefined
  })
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.pathname === "/session" && (input instanceof Request ? input.method : init?.method) === "POST") {
      const id = `ses_created_${createdSessions.length + 1}`
      createdSessions.push(id)
      if (options.sessionDelayMs) await Bun.sleep(options.sessionDelayMs)
      return json({ id })
    }
    if ((input instanceof Request ? input.method : init?.method) === "POST") posts.push(url.pathname)
    if (url.pathname.startsWith("/session/") && !url.pathname.endsWith("/command") && (input instanceof Request ? input.method : init?.method) === "POST")
      return json({})
    if (url.pathname.startsWith("/session/") && url.pathname.endsWith("/command")) {
      const request = input instanceof Request ? input : undefined
      const body = request ? await request.clone().json() : init?.body ? JSON.parse(String(init.body)) : undefined
      if (body?.command) {
        commands.push(body.command)
        commandRequests.push({
          command: body.command,
          arguments: body.arguments,
          parts: body.parts,
          sessionID: url.pathname.split("/")[2],
        })
      }
      return json({})
    }
    return base.fetch(input as RequestInfo, init)
  }) as typeof globalThis.fetch
  const calls = { fetch }
  const events = createEventSource()
  let prompt!: PromptRef
  let ctx!: {
    local: ReturnType<typeof useLocal>
    sync: ReturnType<typeof useSync>
    dialog: ReturnType<typeof useDialog>
  }
  function Probe() {
    ctx = { local: useLocal(), sync: useSync(), dialog: useDialog() }
    // 本体と同じ「空欄の Ctrl+C で終了」「Esc で作業中断」の割り当てを置き、音声入力が先に受け取るかを確かめる。
    useBindings(() => ({
      mode: SENTE_BASE_MODE,
      commands: [
        { name: "app.exit", title: "exit", run: () => void appCalls.exit++ },
        { name: "session.interrupt", title: "interrupt", run: () => void appCalls.interrupt++ },
      ],
      bindings: [
        { key: "ctrl+c", cmd: "app.exit" },
        { key: "escape", cmd: "session.interrupt" },
      ],
    }))
    return (
      <DataProvider>
        <PromptStashProvider>
          <FrecencyProvider>
            <PromptHistoryProvider>
              <EditorContextProvider integration={{}}>
                <LocationProvider>
                  <StashProbe />
                  <Show when={promptShown()}>
                    <Prompt
                      sessionID={promptSessionID}
                      ref={(value) => {
                        if (value) prompt = value
                      }}
                    />
                  </Show>
                </LocationProvider>
              </EditorContextProvider>
            </PromptHistoryProvider>
          </FrecencyProvider>
        </PromptStashProvider>
      </DataProvider>
    )
  }
  function StashProbe() {
    const stash = usePromptStash()
    const toast = useToast()
    stashList = () => stash.list()
    toastMessage = () => toast.currentToast?.message ?? ""
    return null
  }
  function Harness() {
    const renderer = useRenderer()
    const keymap = createDefaultOpenTuiKeymap(renderer)
    const config = createTuiResolvedConfig(options.tui ?? {})
    onCleanup(registerOpencodeKeymap(keymap, renderer, config))
    return (
      <TestTuiContexts paths={{ state, home: state }}>
        <ArgsProvider>
          <OpencodeKeymapProvider keymap={keymap}>
            <TuiConfigProvider config={config}>
              <KVProvider>
                <ThemeProvider mode="dark">
                  <ToastProvider>
                    <SDKProvider url="http://test" directory={directory} fetch={calls.fetch} events={events.source}>
                      <PermissionProvider>
                        <ProjectProvider>
                          <ExitProvider exit={() => {}}>
                            <SyncProvider>
                              <RouteProvider>
                                <LocalProvider>
                                  <DialogProvider>
                                    <Probe />
                                  </DialogProvider>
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
  const app = await testRender(() => <Harness />, { width, height, kittyKeyboard: true })
  await wait(() => !!ctx && ctx.local.model.ready && ctx.sync.status === "complete")
  return { app, ctx, prompt, commands, commandRequests, createdSessions, posts, appCalls, setPromptShown, stashList: () => stashList(), toastMessage: () => toastMessage() }
}


const original = { ...backend, limits: { ...backend.limits } }
afterEach(() => {
  Object.assign(backend, { ...original, limits: { ...original.limits } })
  backend.sent.length = 0
})

// 録音プログラムと文字起こしを差し替える。録音が始まると声相当の音を流し続ける。
// script を渡すと、20ミリ秒ごとに「その回に流す音」を決められる(早送りで長い発話を再現する)。
function fakeVoice(text: string | string[] = "テストを直して", delayMs = 0, script?: (tick: number) => Buffer) {
  const state = { spawned: 0, killed: 0, transcribed: 0, text }
  backend.findRecorder = () => ({ name: "fake", command: "fake", args: [] })
  backend.gitBranch = () => "feat/voice"
  backend.spawn = () => {
    state.spawned++
    const stdout = new PassThrough()
    const proc = Object.assign(new EventEmitter(), {
      stdout,
      stderr: new PassThrough(),
      killed: false,
      kill() {
        if (proc.killed) return
        proc.killed = true
        state.killed++
        clearInterval(timer)
        setImmediate(() => proc.emit("close", null, "SIGKILL"))
      },
    })
    const loud = Buffer.alloc(3200)
    for (let i = 0; i < 1600; i++) loud.writeInt16LE(Math.round(Math.sin(i / 5) * 8000), i * 2)
    let tick = 0
    const timer = setInterval(() => stdout.write(script ? script(tick++) : loud), 20)
    return proc as never
  }
  backend.keyRepeatDelayMs = () => undefined
  backend.keyRepeatIntervalMs = () => undefined
  backend.fetch = async () => {
    state.transcribed++
    if (delayMs) await Bun.sleep(delayMs)
    const reply = Array.isArray(state.text) ? state.text[state.transcribed - 1] : state.text
    return Response.json({ ok: true, text: reply })
  }
  return state
}

function key(name: string, eventType: "press" | "repeat" | "release", source: "kitty" | "raw", extra: Partial<{ ctrl: boolean }> = {}) {
  const sequence = name === "space" ? " " : name === "escape" ? "\x1b" : name === "return" ? "\r" : name
  return new KeyEvent({
    name,
    ctrl: extra.ctrl ?? false,
    meta: false,
    shift: false,
    option: false,
    sequence,
    number: false,
    raw: sequence,
    eventType,
    source,
  })
}


async function waitRecording(
  s: {
    app: { renderOnce: () => Promise<void>; captureCharFrame: () => string }
    toastMessage?: () => string
    ctx?: { dialog: { stack: unknown[] } }
  },
  timeout = 5000,
) {
  const start = Date.now()
  while (true) {
    await s.app.renderOnce()
    if (s.app.captureCharFrame().includes("録音中")) return
    if (Date.now() - start > timeout)
      throw new Error(
        "recording indicator did not appear\n" +
          JSON.stringify({ toast: s.toastMessage?.(), dialogs: s.ctx?.dialog.stack.length, env: { ssh: !!(process.env.SSH_CONNECTION || process.env.SSH_TTY), platform: process.platform } }) +
          "\n" +
          s.app.captureCharFrame().split("\n").filter((line) => line.trim()).join("\n"),
      )
    await Bun.sleep(20)
  }
}

async function setup(
  kv: Record<string, unknown> = { voice_input: { enabled: true }, voice_input_consent: true },
  tui?: Parameters<typeof createTuiResolvedConfig>[0],
) {
  const tmp = await tmpdir()
  // CI の端末ロケールは英語。画面の文言を日本語で確かめるため言語を固定する。
  await Bun.write(path.join(tmp.path, "kv.json"), JSON.stringify({ language: "ja", ...kv }))
  await Bun.write(path.join(tmp.path, "model.json"), JSON.stringify({ recent: [{ providerID: "teai", modelID: "auto" }] }))
  const mounted = await mount(tmp.path, 100, 24, { tui })
  mounted.prompt.focus()
  await wait(() => mounted.app.renderer.currentFocusedEditor instanceof TextareaRenderable)
  const emit = (event: KeyEvent) =>
    mounted.app.renderer.keyInput.emit(event.eventType === "release" ? "keyrelease" : "keypress", event)
  return { ...mounted, tmp, emit }
}

async function teardown(s: Awaited<ReturnType<typeof setup>>) {
  s.prompt.reset()
  s.app.renderer.destroy()
  await s.tmp[Symbol.asyncDispose]()
}

test("kitty: a short space tap is a normal space and nothing is transcribed", async () => {
  const voice = fakeVoice()
  const s = await setup()
  try {
    await s.app.mockInput.pressKeys([" "])
    await Bun.sleep(20)
    s.emit(key("space", "release", "kitty"))
    await s.app.renderOnce()
    expect(s.prompt.current.input).toBe(" ")
    await wait(() => voice.killed === voice.spawned)
    expect(voice.transcribed).toBe(0)
    expect(s.commands).toEqual([])
  } finally {
    await teardown(s)
  }
})

test("kitty: hold space to talk, release inserts the transcript without sending anything", async () => {
  const voice = fakeVoice()
  const s = await setup()
  try {
    s.emit(key("space", "press", "kitty"))
    await wait(() => voice.spawned === 1)
    await waitRecording(s)
    s.emit(key("space", "repeat", "kitty"))
    await Bun.sleep(80)
    s.emit(key("space", "release", "kitty"))
    await wait(() => s.prompt.current.input === "テストを直して")
    expect(voice.killed).toBe(1)
    expect(voice.transcribed).toBe(1)
    await Bun.sleep(30)
    // セッション作成・/v コマンド・モデルへの送信のどれも起きない。
    expect(s.posts).toEqual([])
    expect(s.commands).toEqual([])
  } finally {
    await teardown(s)
  }
})

test("other terminals: holding space is detected from key repeat and ends when repeat stops", async () => {
  const voice = fakeVoice("fix the failing test")
  const s = await setup()
  try {
    s.emit(key("space", "press", "raw"))
    await Bun.sleep(300)
    // 話し始めを落とさないよう録音は先に始まるが、まだ画面には出ない。
    expect(voice.spawned).toBe(1)
    await s.app.renderOnce()
    expect(s.app.captureCharFrame()).not.toContain("録音中")
    // 端末はキーリピートを普通の押下として送ってくる。
    for (let i = 0; i < 6; i++) {
      s.emit(key("space", "press", "raw"))
      await Bun.sleep(40)
    }
    expect(voice.spawned).toBe(1)
    expect(s.prompt.current.input).toBe("")
    await wait(() => s.prompt.current.input === "fix the failing test", 3000)
    expect(voice.killed).toBe(1)
    expect(s.posts).toEqual([])
  } finally {
    await teardown(s)
  }
})

test("other terminals: a single space still types a space, and a following key keeps its order", async () => {
  const voice = fakeVoice()
  const s = await setup()
  try {
    s.emit(key("space", "press", "raw"))
    await Bun.sleep(800)
    expect(s.prompt.current.input).toBe(" ")
    s.prompt.reset()
    await s.app.renderOnce()
    s.emit(key("space", "press", "raw"))
    await s.app.mockInput.pressKeys(["a"])
    await s.app.renderOnce()
    expect(s.prompt.current.input).toBe(" a")
    await wait(() => voice.killed === voice.spawned)
    expect(voice.transcribed).toBe(0)
  } finally {
    await teardown(s)
  }
})

test("Esc cancels a recording: nothing is transcribed or inserted", async () => {
  const voice = fakeVoice()
  const s = await setup()
  try {
    s.emit(key("space", "press", "kitty"))
    await waitRecording(s)
    s.emit(key("escape", "press", "kitty"))
    await wait(() => voice.killed === 1)
    s.emit(key("space", "release", "kitty"))
    await Bun.sleep(50)
    expect(voice.transcribed).toBe(0)
    expect(s.prompt.current.input).toBe("")
  } finally {
    await teardown(s)
  }
})

test("tap mode: space starts, second space sends the transcript", async () => {
  const voice = fakeVoice("テストを直して")
  const s = await setup({ voice_input: { enabled: true, mode: "tap" }, voice_input_consent: true })
  try {
    s.emit(key("space", "press", "kitty"))
    await wait(() => voice.spawned === 1)
    s.emit(key("space", "release", "kitty"))
    await Bun.sleep(600)
    expect(voice.killed).toBe(0)
    s.emit(key("space", "press", "kitty"))
    await wait(() => voice.transcribed === 1)
    // 文字起こしがそのまま送信され、入力欄は空に戻る。
    await wait(() => s.posts.includes("/session/ses_v_space_test/message"), 3000)
    expect(s.prompt.current.input).toBe("")
    expect(s.commands).toEqual([])
  } finally {
    await teardown(s)
  }
})

test("/v off is handled locally and disables the space shortcut", async () => {
  const voice = fakeVoice()
  const s = await setup()
  try {
    s.prompt.set({ input: "/v off", parts: [] })
    await s.app.renderOnce()
    await s.prompt.submit()
    await Bun.sleep(20)
    expect(s.prompt.current.input).toBe("")
    expect(s.posts).toEqual([])
    s.emit(key("space", "press", "kitty"))
    await Bun.sleep(350)
    s.emit(key("space", "release", "kitty"))
    expect(voice.spawned).toBe(0)
    expect(s.prompt.current.input).toBe(" ")
  } finally {
    await teardown(s)
  }
})

test("/v starts a recording that Ctrl+Space finishes", async () => {
  const voice = fakeVoice()
  const s = await setup({ voice_input: { enabled: false }, voice_input_consent: true })
  try {
    await s.app.mockInput.typeText("/v")
    await s.app.renderOnce()
    s.app.mockInput.pressEnter()
    await waitRecording(s)
    expect(s.prompt.current.input).toBe("")
    await Bun.sleep(600)
    s.emit(key("space", "press", "kitty", { ctrl: true }))
    await wait(() => s.prompt.current.input === "テストを直して")
    expect(s.posts).toEqual([])
    expect(s.commands).toEqual([])
  } finally {
    await teardown(s)
  }
})

test("Ctrl+C while recording cancels instead of quitting Sente", async () => {
  const voice = fakeVoice()
  const s = await setup()
  try {
    s.emit(key("space", "press", "kitty"))
    await waitRecording(s)
    s.emit(key("c", "press", "kitty", { ctrl: true }))
    await wait(() => voice.killed === 1)
    expect(s.appCalls.exit).toBe(0)
    expect(voice.transcribed).toBe(0)
    // 録音していない時の Ctrl+C は今まで通り本体へ届く。
    s.emit(key("space", "release", "kitty"))
    s.emit(key("c", "press", "kitty", { ctrl: true }))
    expect(s.appCalls.exit).toBe(1)
  } finally {
    await teardown(s)
  }
})

test("Esc while recording cancels and is not passed on as an interrupt", async () => {
  const voice = fakeVoice()
  const s = await setup()
  try {
    s.emit(key("space", "press", "kitty"))
    await waitRecording(s)
    s.emit(key("escape", "press", "kitty"))
    await wait(() => voice.killed === 1)
    expect(s.appCalls.interrupt).toBe(0)
  } finally {
    await teardown(s)
  }
})

test("a short tap never sends audio for transcription even though recording starts early", async () => {
  const voice = fakeVoice()
  const s = await setup()
  try {
    s.emit(key("space", "press", "kitty"))
    await Bun.sleep(60)
    s.emit(key("space", "release", "kitty"))
    await wait(() => voice.killed === 1)
    await Bun.sleep(50)
    expect(voice.transcribed).toBe(0)
    expect(s.prompt.current.input).toBe(" ")
    expect(s.app.captureCharFrame()).not.toContain("取り消し")
  } finally {
    await teardown(s)
  }
})

test("Japanese IME: holding the full-width space also starts dictation", async () => {
  const voice = fakeVoice()
  const s = await setup()
  try {
    const wide = () =>
      new KeyEvent({ name: "\u3000", ctrl: false, meta: false, shift: false, option: false, sequence: "\u3000", number: false, raw: "\u3000", eventType: "press", source: "raw" })
    s.emit(wide())
    await Bun.sleep(300)
    for (let i = 0; i < 5; i++) {
      s.emit(wide())
      await Bun.sleep(40)
    }
    expect(voice.spawned).toBe(1)
    await wait(() => s.prompt.current.input === "テストを直して", 3000)
    // 単発の全角空白は全角空白のまま入る。
    s.prompt.reset()
    await s.app.renderOnce()
    s.emit(wide())
    await Bun.sleep(800)
    expect(s.prompt.current.input).toBe("\u3000")
  } finally {
    await teardown(s)
  }
})

test("dictation appended to Japanese text gets no extra space", async () => {
  fakeVoice("テストも直して")
  const s = await setup()
  try {
    await s.app.mockInput.typeText("この関数を直して")
    await s.app.renderOnce()
    s.emit(key("space", "press", "kitty", { ctrl: true }))
    await waitRecording(s)
    await Bun.sleep(400)
    s.emit(key("space", "press", "kitty", { ctrl: true }))
    await wait(() => s.prompt.current.input === "この関数を直してテストも直して")
  } finally {
    await teardown(s)
  }
})

test("after a hold auto-stops, the still-held space does not leak into the prompt", async () => {
  const voice = fakeVoice()
  const s = await setup()
  backend.limits = { silenceMs: 60_000, maxMs: 400 }
  try {
    s.emit(key("space", "press", "raw"))
    await Bun.sleep(300)
    for (let i = 0; i < 30; i++) {
      s.emit(key("space", "press", "raw"))
      await Bun.sleep(40)
    }
    await wait(() => s.prompt.current.input.startsWith("テストを直して"), 3000)
    await Bun.sleep(100)
    expect(voice.killed).toBe(1)
    expect(s.prompt.current.input).toBe("テストを直して")
  } finally {
    await teardown(s)
  }
})

test("Enter pressed while transcribing sends once the text arrives", async () => {
  const voice = fakeVoice("テストを直して", 300)
  const s = await setup()
  try {
    s.emit(key("space", "press", "kitty"))
    await waitRecording(s)
    await Bun.sleep(400)
    s.emit(key("space", "release", "kitty"))
    await wait(() => voice.transcribed === 1)
    s.emit(key("return", "press", "kitty"))
    await wait(() => s.posts.includes("/session/ses_v_space_test/message"), 3000)
  } finally {
    await teardown(s)
  }
})

test("tap mode in other terminals: holding the space a little longer does not finish at once", async () => {
  const voice = fakeVoice()
  const s = await setup({ voice_input: { enabled: true, mode: "tap" }, voice_input_consent: true })
  try {
    s.emit(key("space", "press", "raw"))
    await wait(() => voice.spawned === 1)
    for (let i = 0; i < 6; i++) {
      await Bun.sleep(40)
      s.emit(key("space", "press", "raw"))
    }
    await Bun.sleep(100)
    expect(voice.killed).toBe(0)
    await Bun.sleep(400)
    s.emit(key("space", "press", "raw"))
    await wait(() => voice.transcribed === 1)
  } finally {
    await teardown(s)
  }
})

test("before consent, a space never opens the microphone and a hold asks first", async () => {
  const voice = fakeVoice()
  // 既定 ON は macOS だけなので、どの OS でも「ON だが未同意」から始める。
  const s = await setup({ voice_input: { enabled: true } })
  try {
    // ただのタップ: マイクは一度も開かない。
    s.emit(key("space", "press", "kitty"))
    await Bun.sleep(60)
    s.emit(key("space", "release", "kitty"))
    await s.app.renderOnce()
    expect(s.prompt.current.input).toBe(" ")
    expect(voice.spawned).toBe(0)
    s.prompt.reset()
    await s.app.renderOnce()
    // 長押し: 録音せずに説明と確認を出す。
    s.emit(key("space", "press", "kitty"))
    const start = Date.now()
    while (!s.app.captureCharFrame().includes("音声入力を使いますか")) {
      if (Date.now() - start > 5000) throw new Error("consent dialog did not appear\n" + s.app.captureCharFrame())
      await Bun.sleep(20)
      await s.app.renderOnce()
    }
    expect(voice.spawned).toBe(0)
    expect(s.app.captureCharFrame()).toContain("ElevenLabs")
    s.emit(key("space", "release", "kitty"))
    expect(voice.transcribed).toBe(0)
  } finally {
    await teardown(s)
  }
})

test("a fast double space types two spaces instead of starting a recording", async () => {
  const voice = fakeVoice()
  const s = await setup()
  try {
    s.emit(key("space", "press", "raw"))
    await Bun.sleep(30)
    s.emit(key("space", "press", "raw"))
    await s.app.renderOnce()
    expect(s.prompt.current.input).toBe("  ")
    await wait(() => voice.killed === voice.spawned)
    expect(voice.transcribed).toBe(0)
  } finally {
    await teardown(s)
  }
})

test("full-width space from a kitty terminal is still judged by key repeat", async () => {
  const voice = fakeVoice()
  const s = await setup()
  try {
    const wide = () =>
      new KeyEvent({ name: "\u3000", ctrl: false, meta: false, shift: false, option: false, sequence: "\u3000", number: false, raw: "\u3000", eventType: "press", source: "kitty" })
    s.emit(wide())
    await Bun.sleep(300)
    for (let i = 0; i < 5; i++) {
      s.emit(wide())
      await Bun.sleep(40)
    }
    // 離した合図が来なくても、リピートが止まれば確定する。
    await wait(() => s.prompt.current.input === "テストを直して", 3000)
    expect(voice.killed).toBe(1)
  } finally {
    await teardown(s)
  }
})

test("recording hint lists every voice key, including the leader one", async () => {
  fakeVoice()
  const s = await setup()
  try {
    s.emit(key("space", "press", "kitty", { ctrl: true }))
    await waitRecording(s)
    const frame = s.app.captureCharFrame()
    expect(frame).toContain("録音中")
    expect(frame).toMatch(/ctrl\+space か \S+ v/)
  } finally {
    await teardown(s)
  }
})

test("if the prompt closes mid-recording (e.g. a permission prompt), the dictation is stashed, not lost", async () => {
  const voice = fakeVoice("権限の確認中に話した内容")
  const s = await setup()
  try {
    s.emit(key("space", "press", "kitty"))
    await waitRecording(s)
    await Bun.sleep(400)
    s.setPromptShown(false)
    await s.app.renderOnce()
    await wait(() => voice.transcribed === 1)
    await wait(() => s.stashList().some((entry) => entry.input === "権限の確認中に話した内容"))
    expect(voice.killed).toBe(1)
  } finally {
    s.app.renderer.destroy()
    await s.tmp[Symbol.asyncDispose]()
  }
})

test("a 250 ms double space is still two spaces with the default repeat delay", async () => {
  const voice = fakeVoice()
  const s = await setup()
  try {
    s.emit(key("space", "press", "raw"))
    await Bun.sleep(250)
    s.emit(key("space", "press", "raw"))
    await s.app.renderOnce()
    expect(s.prompt.current.input).toBe("  ")
    await wait(() => voice.killed === voice.spawned)
    expect(voice.transcribed).toBe(0)
  } finally {
    await teardown(s)
  }
})

test("if a dialog opens mid-recording, the dictation is stashed and keys go to the dialog", async () => {
  const voice = fakeVoice("ダイアログ中に話した内容")
  const s = await setup()
  try {
    s.emit(key("space", "press", "kitty"))
    await waitRecording(s)
    await Bun.sleep(300)
    void DialogAlert.show(s.ctx.dialog, "権限の確認", "テスト")
    await s.app.renderOnce()
    s.emit(key("space", "release", "kitty"))
    await wait(() => s.stashList().some((entry) => entry.input === "ダイアログ中に話した内容"))
    expect(voice.killed).toBe(1)
    expect(s.prompt.current.input).toBe("")
  } finally {
    s.ctx.dialog.clear()
    await teardown(s)
  }
})

test("if transcription fails after the prompt closed, the user is told", async () => {
  const voice = fakeVoice()
  backend.fetch = async () => (voice.transcribed++, new Response("{}", { status: 500 }))
  const s = await setup()
  try {
    s.emit(key("space", "press", "kitty"))
    await waitRecording(s)
    await Bun.sleep(300)
    s.setPromptShown(false)
    await s.app.renderOnce()
    await wait(() => voice.transcribed === 1)
    await wait(() => s.toastMessage().includes("文字にできませんでした"))
    expect(s.stashList()).toEqual([])
  } finally {
    s.app.renderer.destroy()
    await s.tmp[Symbol.asyncDispose]()
  }
})

function tone(seconds: number, loud: boolean) {
  const samples = Math.round(16000 * seconds)
  const buffer = Buffer.alloc(samples * 2)
  if (loud) for (let i = 0; i < samples; i++) buffer.writeInt16LE(Math.round(Math.sin(i / 5) * 8000), i * 2)
  return buffer
}

test("long dictation shows what has been transcribed while still talking", async () => {
  // 1回ごとに0.5秒ぶんを流す: 16秒話す → 1.5秒黙る → 話し続ける
  const voice = fakeVoice(["最初の文です", "続きです"], 0, (tick) => tone(0.5, !(tick >= 32 && tick < 35)))
  const s = await setup()
  try {
    s.emit(key("space", "press", "kitty"))
    await waitRecording(s)
    await wait(() => voice.transcribed === 1, 5000)
    // 押したまま、先に文字になった分が表示される。
    const start = Date.now()
    while (!s.app.captureCharFrame().includes("最初の文です")) {
      if (Date.now() - start > 5000) throw new Error("partial not shown\n" + s.app.captureCharFrame())
      await Bun.sleep(20)
      await s.app.renderOnce()
    }
    expect(s.prompt.current.input).toBe("")
    s.emit(key("space", "release", "kitty"))
    await wait(() => s.prompt.current.input === "最初の文です続きです", 5000)
    expect(voice.transcribed).toBe(2)
  } finally {
    await teardown(s)
  }
})

test("a custom hold key (f5) works even with text in the prompt; space stays a plain space", async () => {
  const voice = fakeVoice("and add a test")
  const s = await setup(undefined, { voice: { hold_key: "f5" } })
  try {
    await s.app.mockInput.typeText("fix the bug")
    await s.app.renderOnce()
    // Space は普通の空白。
    s.emit(key("space", "press", "kitty"))
    await Bun.sleep(300)
    s.emit(key("space", "release", "kitty"))
    await s.app.renderOnce()
    expect(voice.spawned).toBe(0)
    expect(s.prompt.current.input).toBe("fix the bug ")
    // F5 の短押しは何も入れず、文字起こしにも送らない。
    s.emit(key("f5", "press", "kitty"))
    await Bun.sleep(60)
    s.emit(key("f5", "release", "kitty"))
    await wait(() => voice.killed === voice.spawned)
    expect(voice.transcribed).toBe(0)
    expect(s.prompt.current.input).toBe("fix the bug ")
    // F5 の長押しで録音し、離すと続きに入る。
    s.emit(key("f5", "press", "kitty"))
    await waitRecording(s)
    await Bun.sleep(300)
    s.emit(key("f5", "release", "kitty"))
    await wait(() => s.prompt.current.input === "fix the bug and add a test")
  } finally {
    await teardown(s)
  }
})

test("a modifier hold key (ctrl+k) is matched with its modifier", async () => {
  const voice = fakeVoice("テスト")
  const s = await setup(undefined, { voice: { hold_key: "ctrl+k" } })
  try {
    s.emit(key("k", "press", "kitty"))
    await Bun.sleep(300)
    s.emit(key("k", "release", "kitty"))
    expect(voice.spawned).toBe(0)
    s.prompt.reset()
    await s.app.renderOnce()
    s.emit(key("k", "press", "kitty", { ctrl: true }))
    await waitRecording(s)
    await Bun.sleep(300)
    s.emit(key("k", "release", "kitty", { ctrl: true }))
    await wait(() => s.prompt.current.input === "テスト")
  } finally {
    await teardown(s)
  }
})

test("a modifier hold key stops even if the modifier is released first", async () => {
  const voice = fakeVoice("止まる")
  const s = await setup(undefined, { voice: { hold_key: "ctrl+k" } })
  try {
    // kitty: Ctrl を先に離し、K を離す合図は Ctrl なしで届く。
    s.emit(key("k", "press", "kitty", { ctrl: true }))
    await waitRecording(s)
    await Bun.sleep(300)
    s.emit(key("k", "release", "kitty"))
    await wait(() => s.prompt.current.input === "止まる")
    s.prompt.reset()
    await s.app.renderOnce()
    // kitty 以外: Ctrl を離した後のキーリピートは「k」だけで届く。入力欄に漏らさない。
    s.emit(key("k", "press", "raw", { ctrl: true }))
    await Bun.sleep(300)
    s.emit(key("k", "press", "raw", { ctrl: true }))
    for (let i = 0; i < 6; i++) {
      await Bun.sleep(40)
      s.emit(key("k", "press", "raw"))
    }
    await wait(() => s.prompt.current.input === "止まる", 3000)
    expect(voice.transcribed).toBe(2)
  } finally {
    await teardown(s)
  }
})

test("with a custom hold key, a Ctrl+Space recording still finishes with Space as the hint says", async () => {
  const voice = fakeVoice("確定できる")
  const s = await setup(undefined, { voice: { hold_key: "f5" } })
  try {
    s.emit(key("space", "press", "kitty", { ctrl: true }))
    await waitRecording(s)
    expect(s.app.captureCharFrame()).toContain("Space で確定")
    await Bun.sleep(400)
    s.emit(key("space", "press", "kitty"))
    await wait(() => s.prompt.current.input === "確定できる")
    expect(voice.transcribed).toBe(1)
  } finally {
    await teardown(s)
  }
})

test("a space appears immediately even while a hold is being detected, and is removed if it turns into a hold", async () => {
  const voice = fakeVoice()
  const s = await setup()
  try {
    s.emit(key("space", "press", "raw"))
    await s.app.renderOnce()
    // 長押しかどうか分かる前から、空白は入っている(入力が遅れない)。
    expect(s.prompt.current.input).toBe(" ")
    await Bun.sleep(300)
    for (let i = 0; i < 6; i++) {
      s.emit(key("space", "press", "raw"))
      await Bun.sleep(40)
    }
    // 長押しと分かったら空白は消え、録音になる。
    expect(s.prompt.current.input).toBe("")
    await wait(() => s.prompt.current.input === "テストを直して", 3000)
    expect(voice.transcribed).toBe(1)
  } finally {
    await teardown(s)
  }
})

test("hold mode: holding space mid-sentence dictates at the cursor (Claude Code style), mic opens only once a hold is seen", async () => {
  const voice = fakeVoice("and add a test")
  const s = await setup()
  try {
    await s.app.mockInput.typeText("fix the bug")
    await s.app.renderOnce()
    s.emit(key("space", "press", "raw"))
    await s.app.renderOnce()
    // 文の途中の1回目の Space は普通の空白。まだマイクは開かない(文章を打つたびに開かない)。
    expect(s.prompt.current.input).toBe("fix the bug ")
    await Bun.sleep(300)
    expect(voice.spawned).toBe(0)
    for (let i = 0; i < 6; i++) {
      s.emit(key("space", "press", "raw"))
      await Bun.sleep(40)
    }
    // 長押しと分かったら入れた空白を取り除いて録音する。
    expect(voice.spawned).toBe(1)
    expect(s.prompt.current.input).toBe("fix the bug")
    await wait(() => s.prompt.current.input === "fix the bug and add a test", 3000)
    expect(voice.transcribed).toBe(1)
    expect(s.posts).toEqual([])
  } finally {
    await teardown(s)
  }
})

test("kitty: holding space mid-sentence also dictates; a short tap stays a space and opens nothing", async () => {
  const voice = fakeVoice("and add a test")
  const s = await setup()
  try {
    await s.app.mockInput.typeText("fix the bug")
    await s.app.renderOnce()
    s.emit(key("space", "press", "kitty"))
    await Bun.sleep(40)
    s.emit(key("space", "release", "kitty"))
    await s.app.renderOnce()
    expect(s.prompt.current.input).toBe("fix the bug ")
    expect(voice.spawned).toBe(0)
    await s.app.mockInput.typeText("now")
    await s.app.renderOnce()
    expect(s.prompt.current.input).toBe("fix the bug now")
    s.emit(key("space", "press", "kitty"))
    await waitRecording(s)
    expect(s.prompt.current.input).toBe("fix the bug now")
    await Bun.sleep(200)
    s.emit(key("space", "release", "kitty"))
    await wait(() => s.prompt.current.input === "fix the bug now and add a test")
    expect(voice.transcribed).toBe(1)
  } finally {
    await teardown(s)
  }
})

test("typing words with spaces mid-sentence never opens the microphone", async () => {
  const voice = fakeVoice()
  const s = await setup()
  try {
    await s.app.mockInput.typeText("fix")
    for (const word of ["the", "failing", "test"]) {
      s.emit(key("space", "press", "raw"))
      await s.app.mockInput.typeText(word)
    }
    await Bun.sleep(900)
    await s.app.renderOnce()
    expect(s.prompt.current.input).toBe("fix the failing test")
    expect(voice.spawned).toBe(0)
  } finally {
    await teardown(s)
  }
})

test("dictation lands at the cursor in the middle of the text, keeping what follows", async () => {
  fakeVoice("big")
  const s = await setup()
  try {
    await s.app.mockInput.typeText("hello world")
    await s.app.renderOnce()
    for (let i = 0; i < 6; i++) await s.app.mockInput.pressArrow("left")
    await s.app.renderOnce()
    s.emit(key("space", "press", "kitty"))
    await waitRecording(s)
    await Bun.sleep(200)
    s.emit(key("space", "release", "kitty"))
    await wait(() => s.prompt.current.input === "hello big world")
  } finally {
    await teardown(s)
  }
})

test("tap mode keeps Space as a plain space once the prompt has text", async () => {
  const voice = fakeVoice()
  const s = await setup({ voice_input: { enabled: true, mode: "tap" }, voice_input_consent: true })
  try {
    await s.app.mockInput.typeText("fix")
    await s.app.renderOnce()
    s.emit(key("space", "press", "kitty"))
    await Bun.sleep(300)
    s.emit(key("space", "release", "kitty"))
    await s.app.renderOnce()
    expect(s.prompt.current.input).toBe("fix ")
    expect(voice.spawned).toBe(0)
  } finally {
    await teardown(s)
  }
})

test("closing the consent dialog with Esc only skips this time; voice input stays on", async () => {
  const voice = fakeVoice()
  const s = await setup({ voice_input: { enabled: true } })
  try {
    s.emit(key("space", "press", "kitty"))
    const start = Date.now()
    while (!s.app.captureCharFrame().includes("音声入力を使いますか")) {
      if (Date.now() - start > 5000) throw new Error("consent dialog did not appear\n" + s.app.captureCharFrame())
      await Bun.sleep(20)
      await s.app.renderOnce()
    }
    s.emit(key("space", "release", "kitty"))
    await Bun.sleep(50)
    s.emit(key("escape", "press", "kitty"))
    await wait(() => s.ctx.dialog.stack.length === 0)
    await Bun.sleep(100)
    const saved = JSON.parse(await Bun.file(path.join(s.tmp.path, "kv.json")).text())
    expect(saved.voice_input?.enabled).toBe(true)
    expect(saved.voice_input_consent).toBeUndefined()
    expect(voice.spawned).toBe(0)
  } finally {
    await teardown(s)
  }
})

// 端末内の音声認識の代役。受け取った音の量に応じて、言葉を少しずつ「未確定」として返す。
function fakeLive(words: string[]) {
  const state = { spawned: 0, locale: "" }
  backend.liveHelper = () => "fake-live"
  backend.spawnLive = (_helper, locale) => {
    state.spawned++
    state.locale = locale
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const proc = Object.assign(new EventEmitter(), { stdin, stdout, kill() { setImmediate(() => proc.emit("close", null)) } })
    let bytes = 0
    let shown = 0
    stdin.on("data", (chunk: Buffer) => {
      bytes += chunk.length
      const next = Math.min(words.length, Math.floor(bytes / 6400) + 1)
      if (next > shown) {
        shown = next
        stdout.write(JSON.stringify({ partial: words.slice(0, shown).join("") }) + "\n")
      }
    })
    stdin.on("end", () => {
      stdout.write(JSON.stringify({ final: words.join("") }) + "\n")
      setImmediate(() => proc.emit("close", 0))
    })
    return proc as never
  }
  return state
}

test("live: words appear (not yet final) while talking, and the transcription replaces them on release", async () => {
  fakeVoice("このテストを直してください")
  const live = fakeLive(["この", "テストを", "直して"])
  const s = await setup()
  try {
    s.emit(key("space", "press", "kitty"))
    await waitRecording(s)
    const start = Date.now()
    while (!s.app.captureCharFrame().includes("このテストを直して")) {
      if (Date.now() - start > 3000) throw new Error("live text did not appear " + JSON.stringify(live) + "\n" + s.app.captureCharFrame())
      await Bun.sleep(20)
      await s.app.renderOnce()
    }
    // 未確定の間は入力欄には入れない(表示だけ)。
    expect(s.prompt.current.input).toBe("")
    expect(live.locale).toBe("ja-JP")
    s.emit(key("space", "release", "kitty"))
    await wait(() => s.prompt.current.input === "このテストを直してください")
  } finally {
    await teardown(s)
  }
})

test("live: if transcription fails, the on-device text is inserted with a warning", async () => {
  const voice = fakeVoice("unused")
  backend.fetch = async () => {
    voice.transcribed++
    return new Response("down", { status: 503 })
  }
  fakeLive(["テストを", "直して"])
  const s = await setup()
  try {
    s.emit(key("space", "press", "kitty"))
    await waitRecording(s)
    await Bun.sleep(300)
    s.emit(key("space", "release", "kitty"))
    await wait(() => s.prompt.current.input === "テストを直して", 4000)
    await wait(() => s.toastMessage().includes("音声認識の結果"))
  } finally {
    await teardown(s)
  }
})

test("other sounds are turned down only while recording, never for a plain space", async () => {
  fakeVoice()
  const calls: string[] = []
  backend.duck = async (keep) => (calls.push(`duck ${keep}`), { original: 50, ducked: 15 })
  backend.restore = async (state) => void calls.push(`restore ${state?.original}`)
  const s = await setup()
  try {
    // ただの空白: 先に録音は始まるが、音量は触らない。
    s.emit(key("space", "press", "kitty"))
    await Bun.sleep(40)
    s.emit(key("space", "release", "kitty"))
    await Bun.sleep(100)
    expect(calls.filter((call) => call.startsWith("duck"))).toEqual([])
    s.prompt.reset()
    await s.app.renderOnce()
    s.emit(key("space", "press", "kitty"))
    await waitRecording(s)
    expect(calls).toContain("duck 0.3")
    expect(calls).not.toContain("restore 50")
    await Bun.sleep(200)
    s.emit(key("space", "release", "kitty"))
    // マイクを止めた時点で戻す(文字起こしを待たない)。
    await wait(() => calls.includes("restore 50"))
    await wait(() => s.prompt.current.input === "テストを直して")
    expect(calls.filter((call) => call === "restore 50").length).toBe(1)
  } finally {
    await teardown(s)
  }
})

test("Esc while recording also restores the volume", async () => {
  fakeVoice()
  const calls: string[] = []
  backend.duck = async () => (calls.push("duck"), { original: 40, ducked: 12 })
  backend.restore = async () => void calls.push("restore")
  const s = await setup()
  try {
    s.emit(key("space", "press", "kitty", { ctrl: true }))
    await waitRecording(s)
    s.emit(key("escape", "press", "kitty"))
    await wait(() => calls.includes("restore"))
    expect(calls).toEqual(["duck", "restore"])
  } finally {
    await teardown(s)
  }
})

test("voice.duck=false leaves the volume alone", async () => {
  fakeVoice()
  const keeps: number[] = []
  backend.duck = async (keep) => (keeps.push(keep), undefined)
  const s = await setup(undefined, { voice: { duck: false } })
  try {
    s.emit(key("space", "press", "kitty", { ctrl: true }))
    await waitRecording(s)
    expect(keeps).toEqual([])
  } finally {
    await teardown(s)
  }
})


test("mid-sentence: two deliberate spaces a moment apart stay two spaces and never open the mic", async () => {
  const voice = fakeVoice()
  const s = await setup()
  try {
    await s.app.mockInput.typeText("fix")
    await s.app.renderOnce()
    s.emit(key("space", "press", "raw"))
    await Bun.sleep(450)
    s.emit(key("space", "press", "raw"))
    await Bun.sleep(600)
    await s.app.renderOnce()
    expect(s.prompt.current.input).toBe("fix  ")
    expect(voice.spawned).toBe(0)
  } finally {
    await teardown(s)
  }
})

test("mid-sentence (kitty): a 300 ms space is still a space; only a longer hold records", async () => {
  const voice = fakeVoice()
  const s = await setup()
  try {
    await s.app.mockInput.typeText("fix")
    await s.app.renderOnce()
    s.emit(key("space", "press", "kitty"))
    await Bun.sleep(300)
    s.emit(key("space", "release", "kitty"))
    await Bun.sleep(100)
    await s.app.renderOnce()
    expect(s.prompt.current.input).toBe("fix ")
    expect(voice.spawned).toBe(0)
  } finally {
    await teardown(s)
  }
})

test("mid-sentence: if nothing is heard, the space removed for the hold comes back", async () => {
  fakeVoice("")
  backend.fetch = async () => Response.json({ ok: true, text: "" })
  const s = await setup()
  try {
    await s.app.mockInput.typeText("fix the")
    await s.app.renderOnce()
    s.emit(key("space", "press", "kitty"))
    await waitRecording(s)
    expect(s.prompt.current.input).toBe("fix the")
    await Bun.sleep(200)
    s.emit(key("space", "release", "kitty"))
    await wait(() => s.prompt.current.input === "fix the ", 4000)
  } finally {
    await teardown(s)
  }
})

test("Esc on a mid-sentence hold puts the space back", async () => {
  fakeVoice()
  const s = await setup()
  try {
    await s.app.mockInput.typeText("fix the")
    await s.app.renderOnce()
    s.emit(key("space", "press", "kitty"))
    await waitRecording(s)
    s.emit(key("escape", "press", "kitty"))
    await wait(() => s.prompt.current.input === "fix the ")
  } finally {
    await teardown(s)
  }
})

test("live recognition starts only once a hold is confirmed, never for a plain space", async () => {
  fakeVoice()
  const live = fakeLive(["テスト"])
  const s = await setup()
  try {
    s.emit(key("space", "press", "kitty"))
    await Bun.sleep(40)
    s.emit(key("space", "release", "kitty"))
    await Bun.sleep(100)
    expect(live.spawned).toBe(0)
    s.prompt.reset()
    await s.app.renderOnce()
    s.emit(key("space", "press", "kitty"))
    await waitRecording(s)
    expect(live.spawned).toBe(1)
    s.emit(key("space", "release", "kitty"))
  } finally {
    await teardown(s)
  }
})


test("mid-sentence with a slow key repeat setting: the hold is still detected", async () => {
  const voice = fakeVoice("and more")
  backend.keyRepeatIntervalMs = () => 300
  const s = await setup()
  try {
    await s.app.mockInput.typeText("fix")
    await s.app.renderOnce()
    s.emit(key("space", "press", "raw"))
    await Bun.sleep(700)
    for (let i = 0; i < 4; i++) {
      s.emit(key("space", "press", "raw"))
      await Bun.sleep(300)
    }
    expect(voice.spawned).toBe(1)
    await wait(() => s.prompt.current.input === "fix and more", 4000)
  } finally {
    await teardown(s)
  }
})

test("mid-sentence with a slow repeat setting: three spaces tapped 300 ms apart stay spaces", async () => {
  const voice = fakeVoice()
  backend.keyRepeatIntervalMs = () => 300
  const s = await setup()
  try {
    await s.app.mockInput.typeText("fix")
    await s.app.renderOnce()
    for (let i = 0; i < 3; i++) {
      s.emit(key("space", "press", "raw"))
      await Bun.sleep(i === 0 ? 700 : 300)
    }
    await Bun.sleep(700)
    await s.app.renderOnce()
    expect(voice.spawned).toBe(0)
    expect(s.prompt.current.input).toBe("fix   ")
  } finally {
    await teardown(s)
  }
})
