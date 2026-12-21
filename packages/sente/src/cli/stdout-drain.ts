// Piped stdout/stderr writes complete asynchronously in Bun, so process.exit() can drop
// buffered output. Track in-flight writes so exit paths can wait for them (bounded).
const pending = new Set<Promise<void>>()

function trackWrites(stream: Pick<typeof process.stdout, "write">) {
  const write = stream.write.bind(stream)
  stream.write = ((...args: Parameters<typeof write>) => {
    const [chunk, encoding, cb] = args
    const done = typeof encoding === "function" ? encoding : cb
    const settled = Promise.withResolvers<void>()
    const result = write(chunk, typeof encoding === "function" ? undefined : encoding, (err) => {
      pending.delete(settled.promise)
      settled.resolve()
      done?.(err)
    })
    pending.add(settled.promise)
    return result
  }) as typeof stream.write
}

trackWrites(process.stdout)
trackWrites(process.stderr)

export async function flushStdout(timeoutMs = 2000) {
  if (pending.size === 0) return
  await Promise.race([Promise.all(pending), new Promise((resolve) => setTimeout(resolve, timeoutMs))])
}

// Bounded flush, then exit. Sets process.exitCode first so a concurrent caller without a
// code (e.g. the top-level finally) keeps the same exit status.
export async function flushAndExit(code?: number): Promise<never> {
  if (code !== undefined) process.exitCode = code
  await flushStdout()
  process.exit(code)
}
