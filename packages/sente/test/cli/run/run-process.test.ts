// Subprocess integration tests for `sente run` (non-interactive mode).
// These exercise the real CLI binary against a TestLLMServer running in the
// same process. See `test/lib/cli-process.ts` for the harness — each test uses
// `sente.run(message, opts?)` to spawn `bun src/index.ts run ...` with
// `SENTE_CONFIG_CONTENT` providing the test provider config inline.
import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { reply } from "../../lib/llm-server"
import { cliIt } from "../../lib/cli-process"
import { testProviderConfig } from "../../lib/test-provider"
import { AUTO_REJECT_LIMIT } from "../../../src/cli/cmd/run"
import { ExitCode } from "../../../src/cli/exit-code"

describe("sente run (non-interactive subprocess)", () => {
  // Happy path: prompt completes, output reaches stdout, process exits 0.
  // If this fails, all the others likely will too — debug here first.
  cliIt.concurrent(
    "exits 0 and writes the response to stdout on a successful prompt",
    ({ llm, sente }) =>
      Effect.gen(function* () {
        yield* llm.text("hello from the test llm")
        const result = yield* sente.run("say hi")
        sente.expectExit(result, 0)
        expect(result.stdout).toBe("hello from the test llm\n")
      }),
    60_000,
  )

  // The test model takes text only, so the request must not offer to read images.
  cliIt.concurrent(
    "sends a read tool description that matches what the model can take",
    ({ llm, sente }) =>
      Effect.gen(function* () {
        yield* llm.text("ok")
        sente.expectExit(yield* sente.run("say hi"), 0)
        const input = JSON.stringify(yield* llm.inputs)
        expect(input).toContain("cannot see images")
        expect(input).not.toContain("can read image files")
      }),
    60_000,
  )

  cliIt.concurrent(
    "prints each completed text part in order around a tool continuation",
    ({ llm, sente }) =>
      Effect.gen(function* () {
        yield* llm.push(
          reply().text("  before tool  ").tool("bash", {
            command: "printf tool-output",
            description: "Print deterministic output",
          }),
        )
        yield* llm.text("  after tool  ")

        const result = yield* sente.run("use a tool", {
          extraArgs: ["--dangerously-skip-permissions"],
        })

        sente.expectExit(result, 0)
        expect(result.stdout).toBe("before tool\nafter tool\n")
      }),
    60_000,
  )

  cliIt.concurrent(
    "prints reasoning before text only with --thinking",
    ({ llm, sente }) =>
      Effect.gen(function* () {
        yield* llm.reason("  considering  ", { text: "  answer  " })
        const thinking = yield* sente.run("think", { extraArgs: ["--thinking"] })
        sente.expectExit(thinking, 0)
        expect(thinking.stdout).toBe("Thinking: considering\nanswer\n")

        yield* llm.reason("hidden", { text: "visible" })
        const plain = yield* sente.run("think again")
        sente.expectExit(plain, 0)
        expect(plain.stdout).toBe("visible\n")
      }),
    60_000,
  )

  // Regression for #27371: an unknown model used to hang the process forever
  // waiting on a session.status === idle event that never arrived. The fix
  // makes the SDK call surface an error promptly so the process exits nonzero.
  // We assert nonzero exit AND wall-clock under the harness timeout — a hang
  // would expire the timeout and produce a different (signal-killed) failure.
  // Keep competing CLI startups out of this wall-clock assertion on busy CI runners.
  cliIt.live(
    "exits nonzero promptly when the model is unknown (regression for #27371)",
    ({ sente }) =>
      Effect.gen(function* () {
        const result = yield* sente.run("say hi", {
          model: "test/nonexistent-model",
          timeoutMs: 15_000,
        })
        expect(result.exitCode).not.toBe(0)
        expect(result.durationMs).toBeLessThan(15_000)
      }),
    30_000,
  )

  // The test provider's SSE error item is interpreted by the SDK as an unknown
  // finish, not a fatal provider/session error. Unknown finishes should continue
  // the prompt loop so a subsequent response can complete the run.
  cliIt.concurrent(
    "unknown stream finish preserves partial output and continues",
    ({ llm, sente }) =>
      Effect.gen(function* () {
        yield* llm.push(
          reply().text("partial response").tool("bash", {
            command: "printf tool",
            description: "Print deterministic output",
          }),
        )
        yield* llm.fail("upstream provider exploded mid-stream")
        yield* llm.text("recovered")
        const result = yield* sente.run("trigger midstream error", { timeoutMs: 30_000 })
        expect(result.exitCode).toBe(0)
        expect(result.stdout).toBe("partial response\nrecovered\n")
        expect(result.stderr).not.toContain("upstream provider exploded mid-stream")
      }),
    60_000,
  )

  // --format json puts one JSON object per line on stdout for each emitted
  // event. Consumers (CI scripts, tooling) parse this stream. Asserts the
  // shape so a future event-emit change has to update this expectation.
  cliIt.concurrent(
    "--format json emits parseable line-delimited JSON to stdout",
    ({ llm, sente }) =>
      Effect.gen(function* () {
        yield* llm.text("structured output")
        const result = yield* sente.run("say hi", { format: "json" })
        sente.expectExit(result, 0)

        const events = sente.parseJsonEvents(result.stdout)
        expect(events.length).toBeGreaterThan(0)
        for (const evt of events) {
          expect(typeof evt.type).toBe("string")
          expect(typeof evt.sessionID).toBe("string")
        }
        expect(events.map((event) => event.type)).toEqual(["step_start", "text", "step_finish"])
        expect(events.map(({ timestamp: _, sessionID: __, ...event }) => event)).toEqual([
          { type: "step_start", part: expect.objectContaining({ type: "step-start" }) },
          {
            type: "text",
            part: expect.objectContaining({ type: "text", text: "structured output" }),
          },
          { type: "step_finish", part: expect.objectContaining({ type: "step-finish" }) },
        ])
        expect(result.stdout.endsWith("\n")).toBe(true)
        expect(
          result.stdout
            .split("\n")
            .slice(0, -1)
            .every((line) => line.length > 0),
        ).toBe(true)
      }),
    60_000,
  )

  cliIt.concurrent(
    "--format json emits a pure error record for a rejected prompt request",
    ({ sente }) =>
      Effect.gen(function* () {
        const result = yield* sente.run("use an unknown model", {
          model: "test/nonexistent-model",
          format: "json",
        })

        expect(result.exitCode).not.toBe(0)
        const events = sente.parseJsonEvents(result.stdout)
        expect(events[0]).toEqual({
          type: "error",
          timestamp: expect.any(Number),
          sessionID: expect.any(String),
          exitCode: result.exitCode,
          error: expect.any(Object),
        })
        expect(events).toHaveLength(1)
      }),
    30_000,
  )

  cliIt.concurrent(
    "--format json keeps one error and its exit code in either arrival order",
    ({ home, sente }) => {
      const run = Effect.fnUntraced(function* (first: "session event" | "HTTP response") {
        const sessionID = "ses_test"
        const error = { name: "ProviderAuthError", data: { message: "Test provider rejected credentials" } }
        const requestError = { name: "UnknownError", data: { message: "Request failed" } }
        const replied = Promise.withResolvers<void>()
        const releasing = Promise.withResolvers<void>()
        const server = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.serve({
              hostname: "127.0.0.1",
              port: 0,
              async fetch(request) {
                switch (new URL(request.url).pathname) {
                  case "/session":
                    return Response.json({ id: sessionID, directory: home })
                  case "/config":
                    return Response.json({})
                  case "/event":
                    if (first === "HTTP response") await releasing.promise
                    return new Response(
                      [
                        { type: "session.error", properties: { sessionID, error } },
                        {
                          type: "permission.asked",
                          properties: { id: "per_test", sessionID, permission: "test", patterns: ["test"] },
                        },
                      ]
                        .map((event) => `data: ${JSON.stringify(event)}\n\n`)
                        .join(""),
                      { headers: { "content-type": "text/event-stream" } },
                    )
                  case "/permission/per_test/reply":
                    replied.resolve()
                    return Response.json(true)
                  case `/session/${sessionID}/message`:
                    if (request.method === "GET") {
                      // Cleanup starts after handling the HTTP failure. Let the event through before exiting.
                      releasing.resolve()
                      await replied.promise
                      return Response.json([])
                    }
                    // The permission reply proves the CLI consumed the preceding SSE error.
                    if (first === "session event") await replied.promise
                    return Response.json(requestError, { status: 500 })
                  default:
                    return new Response(null, { status: 404 })
                }
              },
            }),
          ),
          (server) =>
            Effect.sync(() => {
              replied.resolve()
              releasing.resolve()
              void server.stop(true)
            }),
        )
        const result = yield* sente.run("trigger a rejected request", {
          format: "json",
          extraArgs: ["--attach", server.url.href],
          env: { SENTE_SHELL_TIMEOUT_BACKGROUND: "0" },
        })
        const exitCode = first === "session event" ? ExitCode.Auth : ExitCode.Other
        sente.expectExit(result, exitCode)
        expect(sente.parseJsonEvents(result.stdout)).toEqual([
          {
            type: "error",
            timestamp: expect.any(Number),
            sessionID,
            exitCode,
            error: first === "session event" ? error : requestError,
          },
        ])
      })
      return Effect.forEach(["session event", "HTTP response"] as const, run, { discard: true })
    },
    30_000,
  )

  cliIt.concurrent(
    "--format json preserves reasoning, tool, and continuation ordering",
    ({ llm, sente }) =>
      Effect.gen(function* () {
        yield* llm.push(
          reply().reason("reasoning").text("before").tool("bash", {
            command: "printf tool",
            description: "Print deterministic output",
          }),
        )
        yield* llm.text("after")

        const result = yield* sente.run("exercise json records", {
          format: "json",
          extraArgs: ["--thinking", "--dangerously-skip-permissions"],
        })

        expect(result.exitCode).toBe(0)
        const events = sente.parseJsonEvents(result.stdout)
        expect(events.map((event) => event.type)).toEqual([
          "step_start",
          "reasoning",
          "text",
          "tool_use",
          "step_finish",
          "step_start",
          "text",
          "step_finish",
        ])
        expect(events.find((event) => event.type === "reasoning")?.part).toEqual(
          expect.objectContaining({ type: "reasoning", text: "reasoning" }),
        )
        expect(events.find((event) => event.type === "tool_use")?.part).toEqual(
          expect.objectContaining({
            type: "tool",
            tool: "bash",
            state: expect.objectContaining({ status: "completed" }),
          }),
        )
        expect(
          result.stdout
            .split("\n")
            .slice(0, -1)
            .every((line) => line.startsWith("{")),
        ).toBe(true)
      }),
    60_000,
  )

  cliIt.concurrent(
    "--format json records an unknown stream finish and continuation",
    ({ llm, sente }) =>
      Effect.gen(function* () {
        yield* llm.push(
          reply().text("partial json").tool("bash", {
            command: "printf tool",
            description: "Print deterministic output",
          }),
        )
        yield* llm.fail("provider failed")
        yield* llm.text("recovered")
        const result = yield* sente.run("fail after output", { format: "json" })

        const events = sente.parseJsonEvents(result.stdout)
        expect(result.exitCode).toBe(0)
        expect(events.map((event) => event.type)).toEqual([
          "step_start",
          "text",
          "tool_use",
          "step_finish",
          "step_start",
          "step_finish",
          "step_start",
          "text",
          "step_finish",
        ])
        expect(events[1]?.part).toEqual(expect.objectContaining({ type: "text", text: "partial json" }))
        expect(events[5]?.part).toEqual(expect.objectContaining({ type: "step-finish", reason: "unknown" }))
        expect(events[7]?.part).toEqual(expect.objectContaining({ type: "text", text: "recovered" }))
        expect(events.at(-1)?.part).toEqual(expect.objectContaining({ type: "step-finish", reason: "stop" }))
      }),
    60_000,
  )

  cliIt.concurrent(
    "rejects requested permissions by default and allows them with the dangerous flag",
    ({ home, llm, sente }) =>
      Effect.gen(function* () {
        // Nobody can answer the prompt, so the action is refused — but the model
        // is told why and gets to finish, the same as with an explicit deny.
        yield* Effect.promise(() => Bun.write(`${home}/denied-file`, "keep"))
        yield* llm.tool("bash", { command: "rm -f denied-file", description: "Remove a test file" })
        yield* llm.text("continued after rejection")
        const denied = yield* sente.run("request permission", { permission: { bash: "ask" } })
        sente.expectExit(denied, 0)
        expect(denied.stderr).toContain("permission requested: bash")
        expect(denied.stdout).toBe("continued after rejection\n")
        expect(yield* Effect.promise(() => Bun.file(`${home}/denied-file`).exists())).toBe(true)

        yield* llm.reset
        yield* llm.tool("bash", { command: "rm -f allowed-file", description: "Remove a test file" })
        yield* llm.text("continued after approval")
        const allowed = yield* sente.run("request permission", {
          permission: { bash: "ask" },
          extraArgs: ["--dangerously-skip-permissions"],
        })
        sente.expectExit(allowed, 0)
        expect(allowed.stderr).not.toContain("permission requested: bash")
        expect(allowed.stdout).toContain("continued after approval")

        yield* llm.reset
        yield* llm.tool("bash", { command: "touch explicitly-denied", description: "Create a denied marker" })
        yield* llm.text("continued after explicit denial")
        const explicitlyDenied = yield* sente.run("request denied permission", {
          permission: { bash: "deny" },
          extraArgs: ["--dangerously-skip-permissions"],
        })
        sente.expectExit(explicitlyDenied, 0)
        expect(explicitlyDenied.stdout).toContain("continued after explicit denial")
        expect(yield* Effect.promise(() => Bun.file(`${home}/explicitly-denied`).exists())).toBe(false)
      }),
    60_000,
  )

  cliIt.concurrent(
    "stops with the permission exit code when the model keeps asking for refused actions",
    ({ home, llm, sente }) =>
      Effect.gen(function* () {
        for (let i = 0; i <= AUTO_REJECT_LIMIT; i++) {
          yield* llm.tool("bash", { command: `touch refused-${i}`, description: "Create a marker" })
        }
        yield* llm.text("never reached")
        const result = yield* sente.run("keep asking", { permission: { bash: "ask" }, env: { SENTE_SHELL_SANDBOX: "0" } })
        sente.expectExit(result, ExitCode.PermissionDenied)
        expect(result.stdout).not.toContain("never reached")
        expect(result.stderr).toContain(`stopped after ${AUTO_REJECT_LIMIT + 1} actions`)
        expect(yield* Effect.promise(() => Bun.file(`${home}/refused-0`).exists())).toBe(false)
      }),
    60_000,
  )

  // This failure is one the request-level retry does not pick up (status and wording are both
  // outside its lists), so the turn stops at once — exactly the state automatic resume starts
  // from, without first sitting through a minute of built-in backoff.
  cliIt.concurrent(
    "resumes by itself after a transient failure stops the turn, and reports success",
    ({ llm, sente }) =>
      Effect.gen(function* () {
        yield* llm.error(418, { error: { message: "socket closed by peer" } })
        yield* llm.error(418, { error: { message: "socket closed by peer" } })
        yield* llm.text("recovered after resume")
        const result = yield* sente.run("survive an outage", { env: { SENTE_AUTO_RESUME_BASE_MS: "50" } })
        sente.expectExit(result, 0)
        expect(result.stdout).toBe("recovered after resume\n")
      }),
    60_000,
  )

  cliIt.concurrent(
    "does not resume when it is switched off, or when the failure cannot be fixed by waiting",
    ({ llm, sente }) =>
      Effect.gen(function* () {
        yield* llm.error(418, { error: { message: "socket closed by peer" } })
        yield* llm.text("must not be reached")
        const off = yield* sente.run("no resume", { env: { SENTE_AUTO_RESUME_BASE_MS: "0" } })
        expect(off.exitCode).not.toBe(0)
        expect(off.stdout).not.toContain("must not be reached")

        yield* llm.reset
        yield* llm.error(401, { error: { message: "invalid api key" } })
        yield* llm.text("must not be reached")
        const auth = yield* sente.run("bad key", { env: { SENTE_AUTO_RESUME_BASE_MS: "50" } })
        expect(auth.exitCode).not.toBe(0)
        expect(auth.stdout).not.toContain("must not be reached")
      }),
    60_000,
  )

  cliIt.concurrent(
    "gives up after five resumes and exits with the error",
    ({ llm, sente }) =>
      Effect.gen(function* () {
        for (let i = 0; i < 8; i++) yield* llm.error(418, { error: { message: "socket closed by peer" } })
        yield* llm.text("must not be reached")
        const result = yield* sente.run("outage that never ends", { env: { SENTE_AUTO_RESUME_BASE_MS: "20" } })
        expect(result.exitCode).not.toBe(0)
        expect(result.stdout).not.toContain("must not be reached")
        // 1 original + 5 resumes, then it stops: two queued failures are left untouched.
        expect(yield* llm.pending).toBe(3)
      }),
    60_000,
  )

  // The environment prompt only asks the location services for references when the config
  // declares some (asking unconditionally booted that whole service graph on every prompt).
  // Declared references must still reach the model.
  cliIt.concurrent(
    "lists declared references in the system prompt, and nothing when none are declared",
    ({ home, llm, sente }) =>
      Effect.gen(function* () {
        const system = (input: Record<string, unknown> | undefined) => JSON.stringify(input ?? {})
        yield* llm.text("plain")
        sente.expectExit(yield* sente.run("no references"), 0)
        expect(system((yield* llm.inputs).at(-1))).not.toContain("available_references")

        yield* llm.reset
        yield* Effect.promise(() => Bun.write(`${home}/handbook/README.md`, "# handbook"))
        // The test environment skips project config files, so declare it in the (isolated) global one.
        yield* Effect.promise(() =>
          Bun.write(
            `${home}/.config/sente/sente.json`,
            JSON.stringify({
              references: { handbook: { path: `${home}/handbook`, description: "Team handbook for this test" } },
            }),
          ),
        )
        yield* llm.text("with references")
        const result = yield* sente.run("has references")
        sente.expectExit(result, 0)
        const sent = system((yield* llm.inputs).at(-1))
        expect(sent).toContain("available_references")
        expect(sent).toContain("Team handbook for this test")
      }),
    60_000,
  )

  cliIt.live(
    "attach mode sends client-local file contents without a shared path",
    ({ home, llm, sente }) =>
      Effect.gen(function* () {
        const source = `${home}/client-only.txt`
        const sentinel = "client-only attachment sentinel"
        yield* Effect.promise(() => Bun.write(source, sentinel))
        yield* llm.text("attachment received")
        const server = yield* sente.serve()

        const result = yield* sente.run("read the attachment", {
          extraArgs: ["--attach", server.url, `--file=${source}`, "--"],
        })

        sente.expectExit(result, 0)
        const input = JSON.stringify(yield* llm.inputs)
        expect(input).toContain(sentinel)
        expect(input).not.toContain(`file://${source}`)
      }),
    60_000,
  )

  cliIt.concurrent(
    "attach mode rejects local directories before prompt admission",
    ({ home, sente }) =>
      Effect.gen(function* () {
        const result = yield* sente.run("read the directory", {
          extraArgs: ["--attach", "http://127.0.0.1:1", `--file=${home}`, "--"],
        })

        expect(result.exitCode).not.toBe(0)
        expect(result.stderr).toContain("Cannot attach local directory without a shared filesystem")
      }),
    30_000,
  )

  cliIt.live(
    "SIGINT interrupts an active non-interactive run without leaking the process",
    ({ llm, sente }) =>
      Effect.gen(function* () {
        yield* llm.hang
        const run = yield* sente.startRun("wait forever")
        yield* llm.wait(1)
        run.interrupt()
        const result = yield* run.result

        expect(result.exitCode).not.toBe(0)
        expect(result.durationMs).toBeLessThan(30_000)
      }),
    30_000,
  )

  // --goal keeps working until the reviewer agrees; it needs a small model for the reviewer.
  const goalConfig = (url: string) => JSON.stringify({ ...testProviderConfig(url), small_model: "test/test-model" })
  const isReview = (hit: { body: Record<string, unknown> }) => JSON.stringify(hit.body).includes("work_log")

  cliIt.concurrent(
    "--persistent keeps a literal task, verifies it again and returns the final usage",
    ({ llm, sente }) =>
      Effect.gen(function* () {
        yield* llm.textMatch((hit) => !isReview(hit), "draft")
        yield* llm.textMatch(isReview, "VERDICT: continue\nREASON: add tests\nNEXT: check both modes")
        yield* llm.textMatch((hit) => !isReview(hit), "both tests pass")
        yield* llm.textMatch(isReview, "VERDICT: done\nREASON: both modes tested\nNEXT: -")
        const result = yield* sente.run("", {
          extraArgs: [
            "--persistent",
            "describe --budget 99",
            "--goal-budget",
            "1",
            "--goal-max-rounds",
            "3",
            "--persistent-for",
            "30m",
            "--format",
            "json",
          ],
          env: { SENTE_CONFIG_CONTENT: goalConfig(llm.url) },
        })
        sente.expectExit(result, 0)
        const events = result.stdout
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
        const goals = events.filter((item) => item.type === "goal")
        expect(goals).toHaveLength(1)
        const goal = goals[0].goal
        expect(goal).toMatchObject({
          status: "complete",
          objective: "describe --budget 99",
          rounds: 1,
          budget: 1,
          maxRounds: 3,
        })
        expect(goal.persistent.deadline - goal.startedAt).toBe(30 * 60_000)
        expect(goal.reason).toBe("both modes tested")
        expect(events.filter((item) => item.type === "text").map((item) => item.part.text)).toEqual([
          "draft",
          "both tests pass",
        ])
      }),
    60_000,
  )

  cliIt.concurrent(
    "--persistent stops with exit 8 for a blocker and reports the reason",
    ({ llm, sente }) =>
      Effect.gen(function* () {
        yield* llm.textMatch((hit) => !isReview(hit), "need permission")
        yield* llm.textMatch(isReview, "VERDICT: blocked\nREASON: missing approval\nNEXT: -")
        const result = yield* sente.run("", {
          extraArgs: ["--persistent", "write the draft"],
          env: { SENTE_CONFIG_CONTENT: goalConfig(llm.url) },
        })
        sente.expectExit(result, ExitCode.GoalUnmet)
        expect(result.stderr).toContain("missing approval")
        expect(result.stderr).toContain("/persistent resume")
        expect(result.stderr).toMatch(/sente run --session ses_\S+ --persistent-resume/)
      }),
    60_000,
  )

  cliIt.live(
    "--persistent reports a time limit during a provider request only as an unmet task",
    ({ llm, sente }) =>
      Effect.gen(function* () {
        yield* llm.hang
        const result = yield* sente.run("", {
          extraArgs: ["--persistent", "check progress", "--persistent-for", "2s", "--format", "json"],
          env: { SENTE_CONFIG_CONTENT: goalConfig(llm.url) },
          timeoutMs: 30_000,
        })
        sente.expectExit(result, ExitCode.GoalUnmet)
        expect(yield* llm.calls).toBe(1)
        const events = result.stdout
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
        expect(events.filter((event) => event.type === "error")).toHaveLength(0)
        expect(events.filter((event) => event.type === "goal").map((event) => event.goal)).toMatchObject([
          { status: "paused", stoppedBy: "deadline", rounds: 0 },
        ])
      }),
    60_000,
  )

  cliIt.live(
    "--persistent gives a readable resume command at a deadline",
    ({ llm, sente }) =>
      Effect.gen(function* () {
        const env = { SENTE_CONFIG_CONTENT: goalConfig(llm.url) }
        yield* llm.hang
        const deadline = yield* sente.run("", {
          extraArgs: ["--persistent", "check progress", "--persistent-for", "2s"],
          env,
        })
        sente.expectExit(deadline, ExitCode.GoalUnmet)
        expect(deadline.stderr).not.toContain("Aborted")
        expect(deadline.stderr).toMatch(/sente run --session ses_\S+ --persistent-resume --persistent-for/)
        expect(yield* llm.calls).toBe(1)
      }),
    60_000,
  )

  cliIt.concurrent(
    "--persistent preserves real API failures",
    ({ llm, sente }) =>
      Effect.gen(function* () {
        yield* llm.error(400, { error: { message: "Invalid provider request" } })
        const failed = yield* sente.run("", {
          extraArgs: ["--persistent", "check progress", "--format", "json"],
          env: { SENTE_CONFIG_CONTENT: goalConfig(llm.url) },
        })
        sente.expectExit(failed, ExitCode.Network)
        expect(failed.stdout).toContain("Invalid provider request")
      }),
    60_000,
  )

  cliIt.concurrent(
    "--persistent keeps automatic prompts out of plain answers",
    ({ llm, sente }) =>
      Effect.gen(function* () {
        yield* llm.textMatch((hit) => !isReview(hit), "first check")
        yield* llm.textMatch(isReview, "VERDICT: continue\nREASON: not ready\nNEXT: check again")
        yield* llm.textMatch((hit) => !isReview(hit), "checks pass")
        yield* llm.textMatch(isReview, "VERDICT: done\nREASON: verified\nNEXT: -")
        const result = yield* sente.run("", {
          extraArgs: ["--persistent", "run both checks"],
          env: { SENTE_CONFIG_CONTENT: goalConfig(llm.url) },
        })
        sente.expectExit(result, 0)
        expect(result.stdout).toBe("first check\nchecks pass\n")
        expect(result.stderr).toContain("verified")
      }),
    60_000,
  )

  cliIt.concurrent(
    "--persistent cannot spend another request or report success after a tool refusal",
    ({ home, llm, sente }) =>
      Effect.gen(function* () {
        for (const rule of ["ask", "deny"]) {
          yield* llm.reset
          yield* llm.tool("write", { filePath: "answer.txt", content: "blocked" })
          yield* llm.text("incorrect success")
          yield* llm.textMatch(isReview, "VERDICT: done\nREASON: incorrect success\nNEXT: -")
          const result = yield* sente.run("", {
            extraArgs: ["--dir", home, "--persistent", "write an answer", "--format", "json"],
            env: {
              SENTE_CONFIG_CONTENT: JSON.stringify({
                ...testProviderConfig(llm.url),
                small_model: "test/test-model",
                permission: { edit: { "*answer.txt": rule } },
              }),
            },
          })
          sente.expectExit(result, ExitCode.GoalUnmet)
          const events = result.stdout
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line))
          expect(events.find((event) => event.type === "goal")?.goal).toMatchObject({
            status: "paused",
            stoppedBy: "refused",
            judgeCost: 0,
            rounds: 0,
          })
          expect(result.stdout).not.toContain("incorrect success")
          expect(yield* Effect.promise(() => Bun.file(`${home}/answer.txt`).exists())).toBe(false)
          expect(yield* llm.calls).toBe(1)
        }
      }),
    60_000,
  )

  cliIt.concurrent(
    "--persistent refuses conflicting flags or an invalid interval before calling the provider",
    ({ llm, sente }) =>
      Effect.gen(function* () {
        for (const extraArgs of [
          ["--persistent", "task", "--goal", "other"],
          ["--persistent", "task", "--persistent-every", "0s"],
          ["--persistent", "task", "--persistent-for", "1h --budget=50"],
          ["--persistent", "task", "--persistent-status"],
          ["--persistent-resume"],
        ]) {
          const result = yield* sente.run("", { extraArgs })
          sente.expectExit(result, ExitCode.User)
        }
        expect(yield* llm.calls).toBe(0)
      }),
    60_000,
  )

  cliIt.concurrent(
    "--persistent-status is read-only and a new CLI process can resume only a paused task",
    ({ llm, sente }) =>
      Effect.gen(function* () {
        // The general CLI fixture uses :memory:. These four processes must
        // share one database in their isolated XDG_DATA_HOME.
        const env = { SENTE_CONFIG_CONTENT: goalConfig(llm.url), SENTE_DB: "persistent-test.db" }
        const run = (...args: string[]) => sente.run("", { env, extraArgs: ["--format", "json", ...args] })
        const event = (stdout: string) =>
          stdout
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line))
            .find((event) => event.type === "goal")
        yield* llm.textMatch((hit) => !isReview(hit), "waiting for approval")
        yield* llm.textMatch(isReview, "VERDICT: blocked\nREASON: approval required\nNEXT: -")
        const paused = yield* run("--persistent", "check export", "--persistent-for", "1h")
        sente.expectExit(paused, ExitCode.GoalUnmet)
        const { sessionID, goal } = event(paused.stdout)
        const status = yield* run("--session", sessionID, "--persistent-status")
        sente.expectExit(status, 0)
        expect(event(status.stdout).goal).toEqual(goal)
        expect(yield* llm.calls).toBe(2)
        yield* llm.textMatch((hit) => !isReview(hit), "verified")
        yield* llm.textMatch(isReview, "VERDICT: done\nREASON: export works\nNEXT: -")
        const finished = yield* run("--session", sessionID, "--persistent-resume")
        sente.expectExit(finished, 0)
        const end = event(finished.stdout).goal
        expect(end.id).toBe(goal.id)
        expect(end.persistent.deadline).toBe(goal.persistent.deadline)
        expect(end.persistent.runID).not.toBe(goal.persistent.runID)
        const again = yield* run("--session", sessionID, "--persistent-resume")
        sente.expectExit(again, ExitCode.GoalUnmet)
        expect(event(again.stdout)).toBeUndefined()
        expect(yield* llm.calls).toBe(4)
      }),
    90_000,
  )

  cliIt.concurrent(
    "--goal exits 0 and says the goal is met when the reviewer agrees",
    ({ llm, sente }) =>
      Effect.gen(function* () {
        yield* llm.textMatch((hit) => !isReview(hit), "wrote hello.txt and ran cat: hello")
        yield* llm.textMatch(isReview, "VERDICT: done\nREASON: cat shows hello\nNEXT: -")
        const result = yield* sente.run("", {
          extraArgs: ["--goal", "write hello.txt"],
          env: { SENTE_CONFIG_CONTENT: goalConfig(llm.url) },
        })
        sente.expectExit(result, 0)
        expect(result.stderr).toContain("Goal met: cat shows hello")
        expect(result.stderr).toContain("of $3.00")
      }),
    60_000,
  )

  cliIt.concurrent(
    "--goal exits 8 with the reason when the goal stops unmet, and limits reach the server",
    ({ llm, sente }) =>
      Effect.gen(function* () {
        yield* llm.textMatch((hit) => !isReview(hit), "tried")
        yield* llm.textMatch(isReview, "VERDICT: continue\nREASON: the file is still empty\nNEXT: write it")
        yield* llm.textMatch((hit) => !isReview(hit), "tried again")
        yield* llm.textMatch(isReview, "VERDICT: continue\nREASON: the file is still blank\nNEXT: -")
        const result = yield* sente.run("", {
          extraArgs: ["--goal", "write hello.txt", "--goal-max-rounds", "1", "--goal-budget", "2", "--format", "json"],
          env: { SENTE_CONFIG_CONTENT: goalConfig(llm.url) },
        })
        sente.expectExit(result, ExitCode.GoalUnmet)
        const event = result.stdout
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
          .find((item) => item.type === "goal")
        expect(event?.goal?.status).toBe("paused")
        expect(event?.goal?.maxRounds).toBe(1)
        expect(event?.goal?.budget).toBe(2)
        expect(event?.goal?.reason).toContain("1 rounds")
      }),
    60_000,
  )

  cliIt.concurrent(
    "--goal without a reviewer model exits 8 at once instead of waiting",
    ({ llm, sente }) =>
      Effect.gen(function* () {
        const result = yield* sente.run("", { extraArgs: ["--goal", "write hello.txt"], timeoutMs: 30_000 })
        sente.expectExit(result, ExitCode.GoalUnmet)
        expect(result.stderr).toContain("small_model")
        expect(yield* llm.calls).toBe(0)
      }),
    60_000,
  )

  cliIt.concurrent(
    "--goal runs the built-in loop next to a user's own goal command, without its text",
    ({ llm, sente }) =>
      Effect.gen(function* () {
        yield* llm.textMatch((hit) => !isReview(hit), "wrote hello.txt")
        yield* llm.textMatch(isReview, "VERDICT: done\nREASON: cat shows hello\nNEXT: -")
        const config = JSON.stringify({
          ...testProviderConfig(llm.url),
          small_model: "test/test-model",
          command: { goal: { template: "House rule: never continue on your own. $ARGUMENTS" } },
        })
        const result = yield* sente.run("", {
          extraArgs: ["--goal", "write hello.txt", "--goal-budget", "2"],
          env: { SENTE_CONFIG_CONTENT: config },
        })
        sente.expectExit(result, 0)
        expect(result.stderr).toContain("Goal met: cat shows hello")
        const work = (yield* llm.hits).find((hit) => !isReview(hit))
        expect(JSON.stringify(work?.body)).not.toContain("House rule")
        expect(JSON.stringify(work?.body)).not.toContain("--budget")
      }),
    60_000,
  )

  // Each `sente.run` spawns a distinct subprocess; the memory store is shared
  // across them under the same isolated home, so a note saved in one run is
  // recalled in the next. Disabling the flag afterwards must stop recall.
  cliIt.concurrent(
    "remembers a note in one subprocess and recalls it in the next, then stops when disabled",
    ({ llm, sente }) =>
      Effect.gen(function* () {
        const enabled = { SENTE_EXPERIMENTAL_MEMORY: "1" }
        yield* llm.push(reply().tool("memory", { text: "build with bun test" }).text("noted"))
        const first = yield* sente.run("remember the build command", {
          permission: { memory: "allow" },
          env: enabled,
        })
        sente.expectExit(first, 0)

        yield* llm.reset
        yield* llm.text("recalled")
        const second = yield* sente.run("what is the build command", { env: enabled })
        sente.expectExit(second, 0)
        const recalled = JSON.stringify(yield* llm.inputs)
        expect(recalled).toContain("<project_memory>")
        expect(recalled).toContain("build with bun test")

        yield* llm.reset
        yield* llm.text("plain")
        const third = yield* sente.run("what is the build command", { env: { SENTE_EXPERIMENTAL_MEMORY: "0" } })
        sente.expectExit(third, 0)
        const disabled = JSON.stringify(yield* llm.inputs)
        expect(disabled).not.toContain("<project_memory>")
        expect(disabled).not.toContain("build with bun test")
      }),
    60_000,
  )

  cliIt.concurrent(
    "requests permission by default and does not save a declined project note",
    ({ llm, sente }) =>
      Effect.gen(function* () {
        const env = { SENTE_EXPERIMENTAL_MEMORY: "1" }
        const note = "keep the build command unchanged"
        yield* llm.push(reply().tool("memory", { text: note }).text("continued"))
        const declined = yield* sente.run("remember this", { env })
        sente.expectExit(declined, 0)
        expect(declined.stderr).toContain("permission requested: memory")

        yield* llm.reset
        yield* llm.text("no note")
        const recalled = yield* sente.run("what do you remember", { env })
        sente.expectExit(recalled, 0)
        const input = JSON.stringify(yield* llm.inputs)
        expect(input).not.toContain("<project_memory>")
        expect(input).not.toContain(note)
      }),
    60_000,
  )

  cliIt.concurrent(
    "isolates memory per workspace directory",
    ({ home, llm, sente }) =>
      Effect.gen(function* () {
        const enabled = { SENTE_EXPERIMENTAL_MEMORY: "1" }
        yield* Effect.promise(() => Bun.write(`${home}/ws1/.keep`, ""))
        yield* Effect.promise(() => Bun.write(`${home}/ws2/.keep`, ""))
        yield* llm.push(reply().tool("memory", { text: "note for workspace one" }).text("noted"))
        const first = yield* sente.run("remember this", {
          permission: { memory: "allow" },
          env: enabled,
          extraArgs: ["--dir", `${home}/ws1`],
        })
        sente.expectExit(first, 0)

        // Confirm the note really landed in ws1 before checking it stays out of ws2.
        yield* llm.reset
        yield* llm.text("recalled")
        const same = yield* sente.run("what do you remember", { env: enabled, extraArgs: ["--dir", `${home}/ws1`] })
        sente.expectExit(same, 0)
        expect(JSON.stringify(yield* llm.inputs)).toContain("note for workspace one")

        yield* llm.reset
        yield* llm.text("plain")
        const other = yield* sente.run("what do you remember", {
          env: enabled,
          extraArgs: ["--dir", `${home}/ws2`],
        })
        sente.expectExit(other, 0)
        expect(JSON.stringify(yield* llm.inputs)).not.toContain("note for workspace one")
      }),
    60_000,
  )

  cliIt.concurrent(
    "does not offer or recall memory when it is disabled",
    ({ llm, sente }) =>
      Effect.gen(function* () {
        yield* llm.text("plain")
        const result = yield* sente.run("say hi")
        sente.expectExit(result, 0)
        const input = JSON.stringify(yield* llm.inputs)
        expect(input).not.toContain("<project_memory>")
        expect(input).not.toContain('"memory"')
      }),
    60_000,
  )

  cliIt.concurrent(
    "does not recall memory for the plan agent even with a stored note",
    ({ llm, sente }) =>
      Effect.gen(function* () {
        const enabled = { SENTE_EXPERIMENTAL_MEMORY: "1" }
        yield* llm.push(reply().tool("memory", { text: "plan should not see this" }).text("noted"))
        const saved = yield* sente.run("remember this", { permission: { memory: "allow" }, env: enabled })
        sente.expectExit(saved, 0)

        yield* llm.reset
        yield* llm.text("planned")
        const plan = yield* sente.run("what do you remember", {
          env: { ...enabled, SENTE_EXPERIMENTAL_PLAN_MODE: "1" },
          extraArgs: ["--agent", "plan"],
        })
        sente.expectExit(plan, 0)
        const input = JSON.stringify(yield* llm.inputs)
        expect(input).not.toContain("<project_memory>")
        expect(input).not.toContain("plan should not see this")
      }),
    60_000,
  )

  cliIt.concurrent(
    "drops recalled memory when the data policy would block it",
    ({ llm, sente }) =>
      Effect.gen(function* () {
        const enabled = { SENTE_EXPERIMENTAL_MEMORY: "1" }
        yield* llm.push(reply().tool("memory", { text: "secret token=abcdef" }).text("noted"))
        const saved = yield* sente.run("remember this", { permission: { memory: "allow" }, env: enabled })
        sente.expectExit(saved, 0)

        yield* llm.reset
        yield* llm.text("plain")
        const config = JSON.stringify({
          ...testProviderConfig(llm.url),
          dataPolicy: { mode: "block", denyPatterns: ["token=\\w+"] },
        })
        const blocked = yield* sente.run("what do you remember", {
          env: { ...enabled, SENTE_CONFIG_CONTENT: config },
        })
        sente.expectExit(blocked, 0)
        const input = JSON.stringify(yield* llm.inputs)
        expect(input).not.toContain("<project_memory>")
        expect(input).not.toContain("secret token")
      }),
    60_000,
  )

  cliIt.concurrent(
    "masks recalled memory under a newly enabled data policy",
    ({ llm, sente }) =>
      Effect.gen(function* () {
        const enabled = { SENTE_EXPERIMENTAL_MEMORY: "1" }
        yield* llm.push(reply().tool("memory", { text: "run with token=abcdef" }).text("noted"))
        const saved = yield* sente.run("remember this", { permission: { memory: "allow" }, env: enabled })
        sente.expectExit(saved, 0)

        yield* llm.reset
        yield* llm.text("recalled")
        const config = JSON.stringify({
          ...testProviderConfig(llm.url),
          dataPolicy: { mode: "warn", maskPatterns: [{ pattern: "token=\\w+", replacement: "token=[MASKED]" }] },
        })
        const recalled = yield* sente.run("what do you remember", { env: { ...enabled, SENTE_CONFIG_CONTENT: config } })
        sente.expectExit(recalled, 0)
        const input = JSON.stringify(yield* llm.inputs)
        expect(input).toContain("<project_memory>")
        expect(input).toContain("token=[MASKED]")
        expect(input).not.toContain("token=abcdef")
      }),
    60_000,
  )

  cliIt.concurrent(
    "refuses to save a note the data policy would block",
    ({ llm, sente }) =>
      Effect.gen(function* () {
        const enabled = { SENTE_EXPERIMENTAL_MEMORY: "1" }
        // Embed the permission in the config JSON: opts.permission would make
        // the harness rebuild SENTE_CONFIG_CONTENT and drop dataPolicy.
        const config = JSON.stringify({
          ...testProviderConfig(llm.url),
          permission: { memory: "allow" },
          dataPolicy: { mode: "block", denyPatterns: ["token=\\w+"] },
        })
        yield* llm.push(reply().tool("memory", { text: "secret token=abcdef" }).text("noted"))
        const saved = yield* sente.run("remember this", {
          env: { ...enabled, SENTE_CONFIG_CONTENT: config },
        })
        sente.expectExit(saved, 0)

        // The blocked note never reached the store, so a later recall without the
        // policy cannot surface it either.
        yield* llm.reset
        yield* llm.text("plain")
        const recalled = yield* sente.run("what do you remember", { env: enabled })
        sente.expectExit(recalled, 0)
        const input = JSON.stringify(yield* llm.inputs)
        expect(input).not.toContain("<project_memory>")
        expect(input).not.toContain("secret token")
      }),
    60_000,
  )

  cliIt.concurrent(
    "stores the masked form of a note the data policy masks",
    ({ llm, sente }) =>
      Effect.gen(function* () {
        const enabled = { SENTE_EXPERIMENTAL_MEMORY: "1" }
        const config = JSON.stringify({
          ...testProviderConfig(llm.url),
          permission: { memory: "allow" },
          dataPolicy: {
            mode: "warn",
            maskPatterns: [{ pattern: "token=\\w+", replacement: "token=[MASKED]" }],
          },
        })
        yield* llm.push(reply().tool("memory", { text: "run with token=abcdef" }).text("noted"))
        const saved = yield* sente.run("remember this", {
          env: { ...enabled, SENTE_CONFIG_CONTENT: config },
        })
        sente.expectExit(saved, 0)

        yield* llm.reset
        yield* llm.text("recalled")
        const recalled = yield* sente.run("what do you remember", { env: enabled })
        sente.expectExit(recalled, 0)
        const input = JSON.stringify(yield* llm.inputs)
        expect(input).toContain("token=[MASKED]")
        expect(input).not.toContain("token=abcdef")
      }),
    60_000,
  )
})
