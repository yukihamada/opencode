import { describe, expect, test } from "bun:test"
import { LayerNode } from "@sente-ai/core/effect/layer-node"
import { Effect, Layer } from "effect"
import type { Agent } from "../../src/agent/agent"
import { NamedError } from "@sente-ai/core/util/error"
import { Skill } from "../../src/skill"
import { Permission } from "../../src/permission"
import type { Provider } from "../../src/provider/provider"
import { SystemPrompt } from "../../src/session/system"
import { MCP } from "../../src/mcp"
import { testEffect } from "../lib/effect"

const skills: Skill.Info[] = [
  {
    name: "zeta-skill",
    description: "Zeta skill.",
    location: "/tmp/zeta-skill/SKILL.md",
    content: "# zeta-skill",
  },
  {
    name: "alpha-skill",
    description: "Alpha skill.",
    location: "/tmp/alpha-skill/SKILL.md",
    content: "# alpha-skill",
  },
  {
    name: "middle-skill",
    description: "Middle skill.",
    location: "/tmp/middle-skill/SKILL.md",
    content: "# middle-skill",
  },
  {
    name: "manual-skill",
    location: "/tmp/manual-skill/SKILL.md",
    content: "# manual-skill",
  },
]

const build: Agent.Info = {
  name: "build",
  mode: "primary",
  permission: Permission.fromConfig({ "*": "allow" }),
  options: {},
}

const it = testEffect(
  LayerNode.compile(SystemPrompt.node, [
    [
      MCP.node,
      Layer.mock(MCP.Service, {
        instructions: () =>
          Effect.succeed([
            {
              name: "guide-server",
              instructions: "Use lookup before mutate.",
              tools: [],
            },
            {
              name: "tool-server",
              instructions: "Prefer search before update.",
              tools: ["tool-server_search", "tool-server_update"],
            },
          ]),
      }),
    ],
    [
      Skill.node,
      Layer.succeed(
        Skill.Service,
        Skill.Service.of({
          get: (name) => Effect.succeed(skills.find((skill) => skill.name === name)),
          require: (name) => {
            const info = skills.find((skill) => skill.name === name)
            if (info) return Effect.succeed(info)
            return Effect.fail(new Skill.NotFoundError({ name, available: skills.map((skill) => skill.name) }))
          },
          all: () => Effect.succeed(skills),
          dirs: () => Effect.succeed([]),
          available: () => Effect.succeed(skills),
        }),
      ),
    ],
  ]),
)

describe("session.system", () => {
  test("routes GPT-6 IDs to bounded proactive delegation without the old opt-in restriction", () => {
    for (const id of ["gpt-6-astra", "openai/gpt-6-astra"]) {
      const prompt = SystemPrompt.provider({ api: { id } } as Provider.Model)[0]
      expect(prompt).toContain("explicit user requests for subagents are not required")
      expect(prompt).toContain("at most three delegated tasks active")
      expect(prompt).toContain("approved spending limits")
      expect(prompt).toContain("the first answer is not necessarily correct")
      expect(prompt).not.toContain("Do not spawn subagents unless")
    }
  })

  test("selects the Meta prompt for Muse Spark model IDs", () => {
    for (const id of ["meta/muse-spark-preview", "muse-spark-1.1", "muse-spark-1.2"]) {
      const prompt = SystemPrompt.provider({ api: { id } } as Provider.Model)[0]
      expect(prompt).toContain("powered by Muse Spark,")
      expect(prompt).toContain("using Meta Muse Spark.")
      expect(prompt).not.toContain("{{MODEL_NAME}}")
    }
  })

  test("selects the Meta prompt for Muse Glimmer model IDs", () => {
    for (const id of ["meta/muse-glimmer", "meta/muse-glimmer-30b", "muse-glimmer-30b"]) {
      const prompt = SystemPrompt.provider({ api: { id } } as Provider.Model)[0]
      expect(prompt).toContain("powered by Muse Glimmer,")
      expect(prompt).toContain("using Meta Muse Glimmer.")
      expect(prompt).not.toContain("{{MODEL_NAME}}")
    }
  })

  test("no provider prompt introduces the agent as OpenCode", () => {
    // 20261225: told it was OpenCode, the model followed the user's rules for the OpenCode V2 harness
    // (read-only git) and refused to commit a finished fix.
    for (const id of [
      "openai/gpt-6.2-sol",
      "gpt-5.2-codex",
      "gpt-5.2",
      "gpt-4.1",
      "gemini-3-pro",
      "anthropic/claude-fable-5.1",
      "trinity-large",
      "kimi-k3",
      "muse-spark-1.2",
      "auto",
    ]) {
      const prompt = SystemPrompt.provider({ api: { id } } as Provider.Model)[0]
      expect(prompt.slice(0, 200)).toMatch(/You are Sente\b|powered by Sente\b/)
      // Repository URLs are the only place the upstream name may remain.
      expect(prompt.replace(/https:\/\/\S+/g, "")).not.toMatch(/opencode/i)
    }
  })

  it.instance("the environment block tells every agent which harness it runs in", () =>
    Effect.gen(function* () {
      const prompt = yield* SystemPrompt.Service
      const env = yield* prompt.environment({ providerID: "teai", api: { id: "auto" } } as Provider.Model)
      expect(env[0]).toContain("You are running in Sente")
      expect(env[0]).toContain("sections scoped to another harness")
      expect(env[0]).toContain("Tool permission results always apply.")
    }),
  )

  it.instance("every model gets the reporting rules through the environment block", () =>
    // 20261209: a model reported a fail-first check it never ran (the rule then lived in default.txt).
    // 20261218: the default teai/openai/gpt-6.2-sol uses gpt-astra.txt, so it never saw that rule, and it
    // quietly replaced a failing happy-path test without saying so.
    Effect.gen(function* () {
      const prompt = yield* SystemPrompt.Service
      for (const id of ["openai/gpt-6.2-sol", "auto", "anthropic/claude-fable-5.1"]) {
        const env = (yield* prompt.environment({ providerID: "teai", api: { id } } as Provider.Model)).join("\n")
        expect(env).toContain("Report only checks you actually ran in this session.")
        expect(env).toContain("If you skip it, say it was not run.")
        expect(env).toContain("drop, rewrite, or weaken it instead of making it pass, say so in your final answer")
        expect(env).toContain("Before reporting that a tool operation was blocked or could not be completed")
        expect(env).toContain("If a later attempt completed the same operation, report the successful outcome")
        // One copy only: the provider prompt must not repeat the block.
        expect(SystemPrompt.provider({ api: { id } } as Provider.Model)[0]).not.toContain(
          "Report only checks you actually ran",
        )
      }
    }),
  )

  test("work tracking rules keep todowrite from taking a response of its own", () => {
    // 20261212 daily run: 3 of 30 steps were todowrite-only — the first step registered the list
    // before any work ("before or while you work on it"), and status flips were sent alone.
    expect(SystemPrompt.WORK_TRACKING).toContain("in the same response as your first tool call")
    expect(SystemPrompt.WORK_TRACKING).toContain("never spend a response on todowrite alone")
    expect(SystemPrompt.WORK_TRACKING).toContain("mark the last item completed together with the final check")
    expect(SystemPrompt.WORK_TRACKING).not.toContain("before or while you work on it")
  })

  test("selects the Kimi prompt for official provider model IDs", () => {
    for (const providerID of ["kimi-for-coding", "moonshotai", "moonshotai-cn"]) {
      const prompt = SystemPrompt.provider({ providerID, api: { id: "k3" } } as Provider.Model)[0]
      expect(prompt).toContain("# Prompt and Tool Use")
    }
  })

  it.effect("skills output is sorted by name and stable across calls", () =>
    Effect.gen(function* () {
      const prompt = yield* SystemPrompt.Service
      const first = yield* prompt.skills(build)
      const second = yield* prompt.skills(build)
      const output = first ?? (yield* Effect.fail(new NamedError.Unknown({ message: "missing skills output" })))

      expect(first).toBe(second)

      const alpha = output.indexOf("<name>alpha-skill</name>")
      const middle = output.indexOf("<name>middle-skill</name>")
      const zeta = output.indexOf("<name>zeta-skill</name>")

      expect(alpha).toBeGreaterThan(-1)
      expect(middle).toBeGreaterThan(alpha)
      expect(zeta).toBeGreaterThan(middle)
      expect(output).not.toContain("manual-skill")
    }),
  )

  it.effect("MCP output includes connected server instructions", () =>
    Effect.gen(function* () {
      const prompt = yield* SystemPrompt.Service
      const output = yield* prompt.mcp(build)

      expect(output).toBe(
        [
          "<mcp_instructions>",
          '  <server name="guide-server">',
          "    Use lookup before mutate.",
          "  </server>",
          '  <server name="tool-server">',
          "    Prefer search before update.",
          "  </server>",
          "</mcp_instructions>",
        ].join("\n"),
      )
    }),
  )

  it.effect("MCP output omits servers when all advertised tools are denied", () =>
    Effect.gen(function* () {
      const prompt = yield* SystemPrompt.Service
      const output = yield* prompt.mcp(build, Permission.fromConfig({ "tool-server_*": "deny" }))

      expect(output).toBe(
        [
          "<mcp_instructions>",
          '  <server name="guide-server">',
          "    Use lookup before mutate.",
          "  </server>",
          "</mcp_instructions>",
        ].join("\n"),
      )
    }),
  )
})
