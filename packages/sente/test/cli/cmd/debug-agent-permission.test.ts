import { describe, expect, test } from "bun:test"
import { PermissionV1 } from "@sente-ai/core/v1/permission"
import { checkDebugPermission } from "@/cli/cmd/debug/agent.handler"

const req = (permission: string, pattern: string) => ({
  permission,
  patterns: [pattern],
  metadata: {},
  always: [],
})

describe("debug agent permission denial", () => {
  test("names only the denied target and the deciding rule", () => {
    // Shape of a real debug-agent run: many allow rules (skills, tools) plus a catch-all deny.
    // Passing the whole ruleset used to dump every rule into the model's context on each denial.
    const skills = Array.from({ length: 100 }, (_, i) => ({
      permission: "external_directory",
      pattern: `/home/u/.config/sente/skill/s${i}/*`,
      action: "allow" as const,
    }))
    const ruleset: PermissionV1.Rule[] = [
      { permission: "*", pattern: "*", action: "allow" },
      ...skills,
      { permission: "external_directory", pattern: "*", action: "deny" },
    ]

    let error: unknown
    try {
      checkDebugPermission(req("external_directory", "/tmp/runs/signals.md"), ruleset)
    } catch (err) {
      error = err
    }

    expect(error).toBeInstanceOf(PermissionV1.DeniedError)
    const message = (error as PermissionV1.DeniedError).message
    expect(message).toContain("specified a rule")
    expect(message).toContain('external_directory "/tmp/runs/signals.md"')
    expect(message).toContain('"action":"deny"')
    expect(message).toContain("Do not retry it")
    // The dump of every allow rule is what made denials expensive.
    expect(message).not.toContain("/skill/s0/")
    expect(message.length).toBeLessThan(600)
  })

  test("does not throw when the target is allowed", () => {
    const ruleset: PermissionV1.Rule[] = [{ permission: "bash", pattern: "*", action: "allow" }]
    expect(() => checkDebugPermission(req("bash", "ls"), ruleset)).not.toThrow()
  })
})
