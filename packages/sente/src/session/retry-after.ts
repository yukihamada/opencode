export const RETRY_MAX_DELAY = 2_147_483_647 // max 32-bit signed integer for setTimeout

function retryHint(value: string) {
  if (!/^\d+(?:\.\d+)?$/.test(value.trim())) return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

/** HTTP field names are case insensitive. Prefer the more precise millisecond hint. */
export function retryAfter(headers?: Record<string, string>) {
  if (!headers) return undefined
  const fields = Object.entries(headers)
  const ms = fields.find(([key]) => key.toLowerCase() === "retry-after-ms")?.[1]
  const precise = ms && retryHint(ms)
  if (typeof precise === "number") return Math.min(RETRY_MAX_DELAY, Math.ceil(precise))
  const value = fields.find(([key]) => key.toLowerCase() === "retry-after")?.[1]?.trim()
  if (!value) return undefined
  const seconds = retryHint(value)
  if (seconds !== undefined) return Math.min(RETRY_MAX_DELAY, Math.ceil(seconds * 1000))
  // Date.parse also accepts invalid delay hints such as "-9999".
  if (!/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)/i.test(value)) return undefined
  const remaining = Date.parse(value) - Date.now()
  if (remaining > 0) return Math.min(RETRY_MAX_DELAY, remaining)
}
