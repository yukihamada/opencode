import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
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
  lock.lock(); started = true; let queued = pending; pending = []; let over = ended; lock.unlock()
  for buffer in queued { request.append(buffer) }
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
    if started { lock.unlock(); request.append(buffer) } else { pending.append(buffer); lock.unlock() }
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
let failed = false

/// 作ってあればそのパス。なければ undefined(裏で作り始める)。
export function liveHelper(): string | undefined {
  if (process.platform !== "darwin" || process.env.SENTE_VOICE_LIVE === "0") return undefined
  const target = liveHelperPath()
  if (existsSync(target)) return target
  void prepareLiveHelper()
  return undefined
}

/// 補助プログラムを作る(1回だけ・裏で)。swiftc がない・失敗した時は undefined。
export function prepareLiveHelper(): Promise<string | undefined> {
  if (process.platform !== "darwin" || failed) return Promise.resolve(undefined)
  const target = liveHelperPath()
  if (existsSync(target)) return Promise.resolve(target)
  if (building) return building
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
        if (!existsSync(target)) failed = true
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

const DUCK_FILE = () => path.join(stateDir(), "voice-duck.json")

function osascript(script: string) {
  try {
    const out = spawnSync("/usr/bin/osascript", ["-e", script], { encoding: "utf8", timeout: 2000 })
    return out.status === 0 ? out.stdout.trim() : undefined
  } catch {
    return undefined
  }
}

export const volume = {
  /// 出力音量(0〜100)。消音中・読めない時は undefined。
  get(): number | undefined {
    const out = osascript("set s to get volume settings\nif output muted of s then return \"muted\"\nreturn output volume of s")
    const value = Number(out)
    return out && out !== "muted" && Number.isFinite(value) ? value : undefined
  },
  set(value: number) {
    osascript(`set volume output volume ${Math.max(0, Math.min(100, Math.round(value)))}`)
  },
}

export type Duck = { original: number; ducked: number }

/// 音量を keep 倍に下げる(下げた時の記録を返す)。下げる必要がない・できない時は undefined。
export function duck(keep: number, io = volume): Duck | undefined {
  if (keep >= 1) return undefined
  const original = io.get()
  if (original === undefined) return undefined
  const ducked = Math.round(original * Math.max(0, keep))
  if (ducked >= original) return undefined
  io.set(ducked)
  // 途中で落ちても次に起動した時に戻せるよう、元の音量を残す。
  if (process.env.NODE_ENV !== "test") try {
    mkdirSync(stateDir(), { recursive: true, mode: 0o700 })
    writeFileSync(DUCK_FILE(), JSON.stringify({ original, ducked }), { mode: 0o600 })
  } catch {}
  return { original, ducked }
}

/// 元の音量に戻す。下げた後に本人が音量を変えていたら、その値を尊重して触らない。
export function restore(state: Duck | undefined, io = volume) {
  if (!state) return
  if (process.env.NODE_ENV !== "test")
    try {
      rmSync(DUCK_FILE(), { force: true })
    } catch {}
  const now = io.get()
  if (now === state.ducked) io.set(state.original)
}

/// 前回の録音中に Sente が落ちて音量が下がったままなら戻す。
export function recoverDuck(io = volume) {
  if (process.platform !== "darwin") return
  try {
    const saved = JSON.parse(readFileSync(DUCK_FILE(), "utf8")) as Partial<Duck>
    if (typeof saved.original === "number" && typeof saved.ducked === "number")
      restore({ original: saved.original, ducked: saved.ducked }, io)
    else rmSync(DUCK_FILE(), { force: true })
  } catch {}
}

const duckSources = new Set<() => Duck | undefined>()
let exitHooked = false

/// 入力欄ごとに1回呼ぶ。前回落ちた時の音量を戻し、終了時に下げたままにしない。
export function prepareVoiceMac(current: () => Duck | undefined) {
  if (process.platform !== "darwin" || process.env.NODE_ENV === "test") return
  duckSources.add(current)
  if (exitHooked) return
  exitHooked = true
  recoverDuck()
  process.once("exit", () => {
    for (const source of duckSources) restore(source())
  })
}
