import { Flag } from "@sente-ai/core/flag/flag"
import { Effect } from "effect"
import path from "path"

const preserveExerciseGlobalRoot = !!process.env.SENTE_HTTPAPI_EXERCISE_GLOBAL
export const exerciseGlobalRoot =
  process.env.SENTE_HTTPAPI_EXERCISE_GLOBAL ??
  path.join(process.env.TMPDIR ?? "/tmp", `sente-httpapi-global-${process.pid}`)
process.env.XDG_DATA_HOME = path.join(exerciseGlobalRoot, "data")
process.env.XDG_CONFIG_HOME = path.join(exerciseGlobalRoot, "config")
process.env.XDG_STATE_HOME = path.join(exerciseGlobalRoot, "state")
process.env.XDG_CACHE_HOME = path.join(exerciseGlobalRoot, "cache")
process.env.SENTE_DISABLE_SHARE = "true"
// Like test/preload.ts: without this, a developer's ~/.sente/sente.jsonc and SENTE_CONFIG (always set when the
// exerciser runs from Sente's own shell) replace the scenarios' fake provider, so LLM routes fail only locally.
process.env.SENTE_TEST_HOME = path.join(exerciseGlobalRoot, "home")
process.env.SENTE_TEST_MANAGED_CONFIG_DIR = path.join(exerciseGlobalRoot, "managed")
for (const key of ["SENTE_CONFIG", "SENTE_CONFIG_DIR", "SENTE_CONFIG_CONTENT", "SENTE_TUI_CONFIG"]) delete process.env[key]
// Flag reads these two once at import, and it is already imported above.
Flag.SENTE_CONFIG = undefined
Flag.SENTE_CONFIG_CONTENT = undefined
export const exerciseConfigDirectory = path.join(exerciseGlobalRoot, "config", "sente")
export const exerciseDataDirectory = path.join(exerciseGlobalRoot, "data", "sente")

const preserveExerciseDatabase = !!process.env.SENTE_HTTPAPI_EXERCISE_DB
export const exerciseDatabasePath =
  process.env.SENTE_HTTPAPI_EXERCISE_DB ??
  path.join(process.env.TMPDIR ?? "/tmp", `sente-httpapi-exercise-${process.pid}.db`)
process.env.SENTE_DB = exerciseDatabasePath
Flag.SENTE_DB = exerciseDatabasePath

export const original = {
  SENTE_SERVER_PASSWORD: Flag.SENTE_SERVER_PASSWORD,
  SENTE_SERVER_USERNAME: Flag.SENTE_SERVER_USERNAME,
}

export const cleanupExercisePaths = Effect.promise(async () => {
  const fs = await import("fs/promises")
  if (!preserveExerciseDatabase) {
    await Promise.all(
      [exerciseDatabasePath, `${exerciseDatabasePath}-wal`, `${exerciseDatabasePath}-shm`].map((file) =>
        fs.rm(file, { force: true }).catch(() => undefined),
      ),
    )
  }
  if (!preserveExerciseGlobalRoot)
    await fs.rm(exerciseGlobalRoot, { recursive: true, force: true }).catch(() => undefined)
})
