import { expect, test } from "bun:test"
import { PermissionV1 } from "@sente-ai/core/v1/permission"
import { Option, Schema } from "effect"

test("a V1 permission denial requires the denied target", () => {
  const decode = Schema.decodeUnknownSync(PermissionV1.DeniedError)
  const denial = {
    _tag: "PermissionDeniedError",
    ruleset: [{ permission: "read", pattern: "*.env", action: "deny" }],
  }

  expect(decode({ ...denial, permission: "read", pattern: "local.env" }).message).toContain('read "local.env"')
  const decodeOption = Schema.decodeUnknownOption(PermissionV1.DeniedError)
  expect(Option.isNone(decodeOption({ ...denial, permission: "read" }))).toBe(true)
  expect(Option.isNone(decodeOption({ ...denial, pattern: "local.env" }))).toBe(true)
})
