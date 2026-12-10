import fs from "fs"
import * as tty from "node:tty"

export const INTERACTIVE_INPUT_ERROR = "--mini requires a controlling terminal for input"

type InteractiveStdin = {
  stdin: NodeJS.ReadStream
  cleanup?: () => void
}

function openTerminalStdin(path: string): NodeJS.ReadStream {
  return new tty.ReadStream(fs.openSync(path, "r"))
}

export function resolveInteractiveStdin(
  stdin: NodeJS.ReadStream = process.stdin,
  open: (path: string) => NodeJS.ReadStream = openTerminalStdin,
  platform = process.platform,
): InteractiveStdin {
  if (stdin.isTTY) {
    return { stdin }
  }

  const file = platform === "win32" ? "CONIN$" : "/dev/tty"

  try {
    const stream = open(file)
    return {
      stdin: stream,
      cleanup: () => {
        stream.destroy()
      },
    }
  } catch (error) {
    throw new Error(INTERACTIVE_INPUT_ERROR, { cause: error })
  }
}

type RunStdin = Pick<NodeJS.ReadStream, "isTTY" | "on" | "off" | "pause" | "resume">

type ReadRunStdinOptions = {
  hasMessage: boolean
  stdin?: RunStdin
  stat?: () => Pick<fs.Stats, "isFIFO" | "isFile">
  readAll?: () => Promise<string>
  graceMs?: number
  idleMs?: number
}

// `sente run "依頼"` を呼び出し元が閉じない標準入力(ソケット等)つきで起動すると、
// EOF を待って永久に止まっていた。依頼が引数にあり、標準入力がパイプでもファイルでもない時は、
// EOF が来なくても、最初のデータを短い猶予(graceMs)だけ待ち、受信後は idleMs のあいだ
// 新しいデータが来なければ受信済みの内容で進む。受信後の待ちを長めにするのは、
// 少しずつ書き込む呼び出し元(Node の child_process はソケットで渡す)の入力を途中で切らないため。
export async function readRunStdin(options: ReadRunStdinOptions): Promise<string | undefined> {
  const stdin = options.stdin ?? process.stdin
  const readAll = options.readAll ?? (() => Bun.stdin.text())
  if (stdin.isTTY) return undefined
  if (!options.hasMessage) return readAll()

  let stat: Pick<fs.Stats, "isFIFO" | "isFile">
  try {
    stat = (options.stat ?? (() => fs.fstatSync(0)))()
  } catch {
    return readAll()
  }
  if (stat.isFIFO() || stat.isFile()) return readAll()

  const graceMs = options.graceMs ?? 300
  const idleMs = options.idleMs ?? 2000
  return new Promise<string | undefined>((resolve) => {
    const chunks: Buffer[] = []
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      stdin.off("data", onData)
      stdin.off("end", finish)
      stdin.off("error", finish)
      stdin.pause()
      resolve(chunks.length ? Buffer.concat(chunks).toString("utf8") : undefined)
    }
    const onData = (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk)
      clearTimeout(timer)
      timer = setTimeout(finish, idleMs)
    }
    let timer = setTimeout(finish, graceMs)
    stdin.on("data", onData)
    stdin.on("end", finish)
    stdin.on("error", finish)
    stdin.resume()
  })
}
