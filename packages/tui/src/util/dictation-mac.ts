import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"

// macOS だけの音声入力の補助。
// 1) 話しながらの「未確定」表示: 端末内の音声認識(SFSpeechRecognizer・端末内処理)に録音中の音を流し、
//    途中経過を1行ずつ受け取る。確定の文字は従来どおり koe.live が作る(こちらは表示と予備だけ)。
//    補助プログラムは初回に swiftc でこの端末向けに作る(Xcode Command Line Tools は git と一緒に入る)。
//    作れない・許可がない時は黙って使わない。
// 2) 録音中は他の音を小さくする: システムの出力音量を下げ、終わったら戻す(途中で本人が変えていたら触らない)。

const LIVE_SWIFT = String.raw`import Foundation
import Speech
import AVFoundation
// 標準入力の 16kHz・16bit・mono PCM を端末内の音声認識へ流し、途中経過を1行ずつ JSON で出す。
setvbuf(stdout, nil, _IOLBF, 0)
func emit(_ obj: [String: Any]) {
  if let d = try? JSONSerialization.data(withJSONObject: obj), let s = String(data: d, encoding: .utf8) { print(s) }
}
let arg = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : ""
let locale = arg.isEmpty ? Locale.current : Locale(identifier: arg)
let format = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: true)!
let request = SFSpeechAudioBufferRecognitionRequest()
request.shouldReportPartialResults = true
request.addsPunctuation = true
request.taskHint = .dictation
// 音は読み始めから受け取り、許可と準備が済むまで手元にためる(話し始めを落とさない)。
var started = false
var ended = false
var pending: [AVAudioPCMBuffer] = []
let lock = NSLock()
var task: SFSpeechRecognitionTask?
func start() {
  guard let recognizer = SFSpeechRecognizer(locale: locale), recognizer.isAvailable else { emit(["error": "unavailable"]); exit(3) }
  // 音声をどこにも送らない端末内の認識だけを使う(使えない言語・端末なら何もしない)。
  guard recognizer.supportsOnDeviceRecognition else { emit(["error": "no on-device recognition"]); exit(3) }
  request.requiresOnDeviceRecognition = true
  task = recognizer.recognitionTask(with: request) { result, error in
    if let r = result {
      emit([r.isFinal ? "final" : "partial": r.bestTranscription.formattedString])
      if r.isFinal { exit(0) }
    }
    if let e = error { emit(["error": e.localizedDescription]); exit(4) }
  }
  // ためていた音を、後から届く音より先に入れる(順番を崩さないよう鍵を持ったまま)。
  lock.lock()
  for buffer in pending { request.append(buffer) }
  pending = []
  started = true
  let over = ended
  lock.unlock()
  if over { request.endAudio() }
}
SFSpeechRecognizer.requestAuthorization { status in
  if status != .authorized { emit(["error": "not authorized"]); exit(5) }
  DispatchQueue.main.async { start() }
}
DispatchQueue.global().async {
  let input = FileHandle.standardInput
  // パイプからは奇数バイトで届くことがある。半端な1バイトは次に回す(16bit の区切りをずらさない)。
  var carry = Data()
  while true {
    let read = input.readData(ofLength: 3200)
    if read.isEmpty { break }
    var data = carry + read
    if data.count % 2 == 1 { carry = data.suffix(1); data = data.prefix(data.count - 1) } else { carry = Data() }
    let frames = AVAudioFrameCount(data.count / 2)
    guard frames > 0, let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames) else { continue }
    buffer.frameLength = frames
    data.withUnsafeBytes { raw in memcpy(buffer.int16ChannelData![0], raw.baseAddress!, Int(frames) * 2) }
    lock.lock()
    if started { request.append(buffer) } else { pending.append(buffer) }
    lock.unlock()
  }
  lock.lock(); ended = true; let ready = started; lock.unlock()
  if ready { request.endAudio() }
  DispatchQueue.main.asyncAfter(deadline: .now() + 3) { exit(0) }
}
dispatchMain()
`

const LIVE_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>io.teai.sente.live-dictation</string>
<key>CFBundleName</key><string>Sente Live Dictation</string>
<key>NSSpeechRecognitionUsageDescription</key><string>Sente shows your words while you dictate. Recognition stays on this Mac.</string>
</dict></plist>
`

function dataDir() {
  return path.join(process.env.XDG_DATA_HOME || path.join(homedir(), ".local", "share"), "sente", "bin")
}

function stateDir() {
  return path.join(process.env.XDG_STATE_HOME || path.join(homedir(), ".local", "state"), "sente")
}

/// ソースが変われば作り直すよう、名前に内容のハッシュを入れる。
export function liveHelperPath() {
  const hash = createHash("sha256").update(LIVE_SWIFT).update(LIVE_PLIST).digest("hex").slice(0, 12)
  return path.join(dataDir(), `sente-live-dictation-${hash}`)
}

let building: Promise<string | undefined> | undefined

/// 作れなかった記録が1日以内か(一時的な失敗でずっと使えなくならないよう、1日たてば試し直す)。
function recentlyFailed(marker: string) {
  try {
    return Date.now() - statSync(marker).mtimeMs < 86_400_000
  } catch {
    return false
  }
}

// 音声認識の許可がない(断られた)と分かったら、この起動中は未確定表示を出さない。
let liveDenied = false
export function markLiveDenied() {
  liveDenied = true
}
export function liveDeniedNow() {
  return liveDenied
}
let failed = false

/// 作ってあればそのパス。なければ undefined(裏で作り始める)。
export function liveHelper(): string | undefined {
  if (process.platform !== "darwin" || process.env.SENTE_VOICE_LIVE === "0" || liveDenied) return undefined
  const target = liveHelperPath()
  if (existsSync(target)) return target
  void prepareLiveHelper()
  return undefined
}

/// 補助プログラムが用意できているか(作り始めはしない)。
export function liveReady() {
  return process.platform === "darwin" && process.env.SENTE_VOICE_LIVE !== "0" && !liveDenied && existsSync(liveHelperPath())
}

/// 開発ツール(Command Line Tools / Xcode)が入っているか。入っていない時に xcrun を呼ぶと
/// 「インストールしますか」の画面が出るので、先に xcode-select -p で確かめる(画面は出ない)。
function hasDeveloperTools() {
  try {
    return spawnSync("/usr/bin/xcode-select", ["-p"], { stdio: "ignore", timeout: 2000 }).status === 0
  } catch {
    return false
  }
}

/// 補助プログラムを作る(1回だけ・裏で)。swiftc がない・失敗した時は undefined。
export function prepareLiveHelper(): Promise<string | undefined> {
  if (process.platform !== "darwin" || failed || process.env.SENTE_VOICE_LIVE === "0") return Promise.resolve(undefined)
  const target = liveHelperPath()
  if (existsSync(target)) return Promise.resolve(target)
  if (building) return building
  // 前に作れなかった(同じ版)なら毎回は試さない。
  if (recentlyFailed(`${target}.failed`) || !hasDeveloperTools()) {
    failed = true
    return Promise.resolve(undefined)
  }
  building = new Promise((resolve) => {
    try {
      const work = path.join(dataDir(), `.build-${process.pid}`)
      mkdirSync(work, { recursive: true, mode: 0o700 })
      writeFileSync(path.join(work, "live.swift"), LIVE_SWIFT)
      writeFileSync(path.join(work, "Info.plist"), LIVE_PLIST)
      const out = path.join(work, "live")
      // xcrun 経由で Command Line Tools の swiftc を使う。無ければ(未導入)すぐ失敗する。
      const proc = spawn(
        "/usr/bin/xcrun",
        ["--sdk", "macosx", "swiftc", "-O", "-suppress-warnings", "live.swift", "-o", out,
          "-Xlinker", "-sectcreate", "-Xlinker", "__TEXT", "-Xlinker", "__info_plist", "-Xlinker", "Info.plist"],
        { cwd: work, stdio: "ignore" },
      )
      const timer = setTimeout(() => proc.kill("SIGKILL"), 120_000)
      proc.on("error", () => done(false))
      proc.on("close", (code) => done(code === 0))
      function done(ok: boolean) {
        clearTimeout(timer)
        try {
          if (ok && existsSync(out)) renameSync(out, target)
        } catch {}
        rmSync(work, { recursive: true, force: true })
        if (!existsSync(target)) {
          failed = true
          try {
            writeFileSync(`${target}.failed`, "")
          } catch {}
        } else removeOldHelpers(target)
        building = undefined
        resolve(existsSync(target) ? target : undefined)
      }
    } catch {
      failed = true
      building = undefined
      resolve(undefined)
    }
  })
  return building
}

/// 版が変わって使わなくなった補助プログラムを消す。
function removeOldHelpers(keep: string) {
  try {
    for (const name of readdirSync(dataDir()))
      if (name.startsWith("sente-live-dictation-") && path.join(dataDir(), name) !== keep) rmSync(path.join(dataDir(), name), { force: true })
  } catch {}
}

/// 文字起こしの2文字コードを端末の音声認識のロケールにする。不明なら ""(端末の言語)。
export function liveLocale(code: string | undefined) {
  const map: Record<string, string> = {
    ja: "ja-JP", en: "en-US", ko: "ko-KR", es: "es-ES", fr: "fr-FR", de: "de-DE", it: "it-IT", pt: "pt-BR",
    nl: "nl-NL", ru: "ru-RU", tr: "tr-TR", pl: "pl-PL", sv: "sv-SE", da: "da-DK", no: "nb-NO", cs: "cs-CZ",
    el: "el-GR", hi: "hi-IN", id: "id-ID", uk: "uk-UA",
  }
  return code ? (map[code] ?? code) : ""
}

// ---- 録音中に他の音を小さくする ----
// 音量の読み書きは osascript(約0.1秒)なので、キー操作を止めないよう非同期で行う。
// Sente が落ちても・端末を閉じても戻るよう、下げた時に小さな見張り役(sh)を切り離して起動する。
// 見張り役は Sente のプロセスが消えたら音量を戻して終わり、普通に戻した時は Sente が止める。

const DUCK_FILE = (pid = process.pid) => path.join(stateDir(), `voice-duck-${pid}.json`)
const GET_VOLUME = 'set s to get volume settings\nif output muted of s then return "muted"\nreturn output volume of s'

function osascriptAsync(script: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    try {
      const proc = spawn("/usr/bin/osascript", ["-e", script], { stdio: ["ignore", "pipe", "ignore"] })
      let out = ""
      const timer = setTimeout(() => proc.kill("SIGKILL"), 3000)
      proc.stdout?.on("data", (data: Buffer) => (out += data.toString()))
      proc.on("error", () => (clearTimeout(timer), resolve(undefined)))
      proc.on("close", (code) => (clearTimeout(timer), resolve(code === 0 ? out.trim() : undefined)))
    } catch {
      resolve(undefined)
    }
  })
}

function parseVolume(out: string | undefined) {
  const value = Number(out)
  return out && out !== "muted" && Number.isFinite(value) ? value : undefined
}

export type VolumeIO = {
  get(): Promise<number | undefined>
  set(value: number): Promise<void>
  /// 消音中でも読める音量の値と消音かどうか。
  raw?(): Promise<{ level: number; muted: boolean } | undefined>
  /// 消音のまま音量の値だけ戻す(音量を変えると消音が解けるので、同じ呼び出しで消音に戻す)。
  setMuted?(value: number): Promise<void>
}

const clampVolume = (value: number) => Math.max(0, Math.min(100, Math.round(value)))

export const volume: VolumeIO = {
  /// 出力音量(0〜100)。消音中・読めない時は undefined。
  get: async () => parseVolume(await osascriptAsync(GET_VOLUME)),
  set: async (value: number) => {
    await osascriptAsync(`set volume output volume ${clampVolume(value)}`)
  },
  raw: async () => {
    const out = await osascriptAsync('set s to get volume settings\nreturn ((output volume of s) as text) & "," & ((output muted of s) as text)')
    const [level, muted] = (out ?? "").split(",")
    const value = Number(level)
    return Number.isFinite(value) && level !== "" ? { level: value, muted: muted === "true" } : undefined
  },
  setMuted: async (value: number) => {
    await osascriptAsync(`set volume output volume ${clampVolume(value)}\nset volume with output muted`)
  },
}

export type Duck = { original: number; ducked: number; guard?: number }

// 下げた値として読み戻した値は、内部の小数の丸めで ±1 ずれることがある。
const SAME = (a: number | undefined, b: number) => a !== undefined && Math.abs(a - b) <= 1

function alive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

function otherDucking() {
  try {
    return readdirSync(stateDir()).some((name) => {
      const match = /^voice-duck-(\d+)\.json$/.exec(name)
      return !!match && Number(match[1]) !== process.pid && alive(Number(match[1]))
    })
  } catch {
    return false
  }
}

// 下げる・戻すは必ず1本の列で順に行う(離してすぐ押し直した時、戻しきる前の低い音量を
// 「元の音量」と読んでしまわないように)。
let volumeQueue: Promise<unknown> = Promise.resolve()
function inOrder<T>(task: () => Promise<T>): Promise<T> {
  const next = volumeQueue.then(task, task)
  volumeQueue = next.catch(() => {})
  return next
}

/// 音量を keep 倍に下げる(下げた時の記録を返す)。下げる必要がない・できない時は undefined。
/// 別の Sente が下げている最中なら重ねて下げない(元の音量を取り違えないため)。
export function duck(keep: number, io: VolumeIO = volume, guard = true): Promise<Duck | undefined> {
  return inOrder(async () => {
    if (keep >= 1 || (guard && otherDucking())) return undefined
    const original = await io.get()
    if (original === undefined) return undefined
    const target = Math.round(original * Math.max(0, keep))
    if (target >= original) return undefined
    const state: Duck = { original, ducked: target }
    // 下げる前に記録と見張り役を用意する(下げた直後に落ちても戻せるように)。
    if (guard && process.env.NODE_ENV !== "test") {
      try {
        mkdirSync(stateDir(), { recursive: true, mode: 0o700 })
        writeFileSync(DUCK_FILE(), JSON.stringify(state), { mode: 0o600 })
        state.guard = startGuard(state)
      } catch {}
    }
    await io.set(target)
    state.ducked = (await io.get()) ?? target
    return state
  })
}

/// Sente が消えたら音量を戻す見張り役。記録ファイルの場所は環境変数で渡す(引用符の問題を避ける)。
function startGuard(state: Duck) {
  const script = [
    `while kill -0 ${process.pid} 2>/dev/null; do sleep 1; done`,
    `[ -f "$DUCK_FILE" ] || exit 0`,
    `now=$(/usr/bin/osascript -e 'output volume of (get volume settings)' 2>/dev/null)`,
    `muted=$(/usr/bin/osascript -e 'output muted of (get volume settings)' 2>/dev/null)`,
    // 読めない時など数字でない時は音量に触らず記録だけ消す。
    `case "$now" in ''|*[!0-9]*) rm -f "$DUCK_FILE"; exit 0;; esac`,
    // 下げた値は読み戻しで少しずれることがあるので ±2 まで同じとみなす。
    `d=$((now - ${state.ducked}))`,
    `if [ "$d" -ge -2 ] && [ "$d" -le 2 ]; then`,
    // 消音中は消音を保ったまま値だけ戻す(音量を変えると消音が解けるので同じ呼び出しで戻す)。
    `  if [ "$muted" = "true" ]; then /usr/bin/osascript -e 'set volume output volume ${state.original}' -e 'set volume with output muted'; else /usr/bin/osascript -e 'set volume output volume ${state.original}'; fi`,
    `fi`,
    `rm -f "$DUCK_FILE"`,
  ].join("\n")
  const proc = spawn("/bin/sh", ["-c", script], {
    detached: true,
    stdio: "ignore",
    env: { PATH: "/usr/bin:/bin", DUCK_FILE: DUCK_FILE() },
  })
  proc.unref()
  return proc.pid
}

/// 元の音量に戻す。下げた後に本人が音量を変えていたら、その値を尊重して触らない。
/// 戻し終えてから見張り役と記録を片付ける(戻す途中で落ちても見張り役が戻す)。
export function restore(state: Duck | undefined, io: VolumeIO = volume): Promise<void> {
  if (!state) return Promise.resolve()
  return inOrder(async () => {
    const raw = io.raw ? await io.raw() : undefined
    if (raw?.muted) {
      // 録音中に消音にした: 消音は保ったまま、解除した時に元の音量になるよう値だけ戻す。
      if (SAME(raw.level, state.ducked) && io.setMuted) await io.setMuted(state.original)
    } else if (SAME(raw ? raw.level : await io.get(), state.ducked)) await io.set(state.original)
    if (state.guard)
      try {
        process.kill(state.guard, "SIGKILL")
      } catch {}
    if (process.env.NODE_ENV !== "test")
      try {
        rmSync(DUCK_FILE(), { force: true })
      } catch {}
  })
}

/// 終了時(同期)。見張り役も後から戻すが、すぐ戻せる時はここで戻す。
export function restoreSync(state: Duck | undefined) {
  if (!state) return
  try {
    const now = parseVolume(spawnSync("/usr/bin/osascript", ["-e", GET_VOLUME], { encoding: "utf8", timeout: 2000 }).stdout?.trim())
    // 消音中・読めない時は、消音を保って戻せる見張り役に任せる(記録と見張り役を残す)。
    if (now === undefined) return
    if (SAME(now, state.ducked)) spawnSync("/usr/bin/osascript", ["-e", `set volume output volume ${state.original}`], { timeout: 2000 })
    rmSync(DUCK_FILE(), { force: true })
    if (state.guard) process.kill(state.guard, "SIGKILL")
  } catch {}
}

/// 見張り役も動けずに音量が下がったままの記録(プロセスが消えた分)を片付けて戻す。
export async function recoverDuck(io: VolumeIO = volume) {
  if (process.platform !== "darwin") return
  let names: string[] = []
  try {
    names = readdirSync(stateDir()).filter((name) => /^voice-duck-\d+\.json$/.test(name) || name === "voice-duck.json")
  } catch {
    return
  }
  for (const name of names) {
    const pid = Number(/(\d+)/.exec(name)?.[1])
    if (pid && alive(pid)) continue
    const file = path.join(stateDir(), name)
    try {
      const saved = JSON.parse(readFileSync(file, "utf8")) as Partial<Duck>
      rmSync(file, { force: true })
      if (typeof saved.original === "number" && typeof saved.ducked === "number" && SAME(await io.get(), saved.ducked))
        await io.set(saved.original)
    } catch {
      rmSync(file, { force: true })
    }
  }
}

const duckSources = new Set<() => Duck | undefined>()
let exitHooked = false

/// 入力欄ごとに呼ぶ(戻り値で登録を外す)。前回の下げたままを戻し、終了時に下げたままにしない。
export function prepareVoiceMac(current: () => Duck | undefined) {
  if (process.platform !== "darwin" || process.env.NODE_ENV === "test") return () => {}
  duckSources.add(current)
  if (!exitHooked) {
    exitHooked = true
    void recoverDuck()
    process.once("exit", () => {
      for (const source of duckSources) restoreSync(source())
    })
  }
  return () => void duckSources.delete(current)
}
