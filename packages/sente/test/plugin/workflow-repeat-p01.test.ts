import { describe, expect } from "bun:test"
import { Cause, Effect } from "effect"
import { CrossSpawnSpawner } from "@sente-ai/core/cross-spawn-spawner"
import { Npm } from "@sente-ai/core/npm"
import path from "path"
import { Account } from "../../src/account/account"
import { Auth } from "../../src/auth"
import { RuntimeFlags } from "../../src/effect/runtime-flags"
import { Plugin } from "../../src/plugin/index"

import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { AccountTest } from "../fake/account"
import { AuthTest } from "../fake/auth"
import { NpmTest } from "../fake/npm"
import { AppNodeBuilder } from "@sente-ai/core/effect/app-node-builder"
import { LayerNode } from "@sente-ai/core/effect/layer-node"

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Plugin.node, CrossSpawnSpawner.node]), [
    [Auth.node, AuthTest.empty],
    [Account.node, AccountTest.empty],
    [Npm.node, NpmTest.noop],
    [RuntimeFlags.node, RuntimeFlags.layer({ disableDefaultPlugins: true })],
  ]),
)

const fixture = new URL("./fixtures/repeat-stop.ts", import.meta.url)

describe("plugin.trigger with a stateful plugin", () => {
  it.instance("propagates repeated hook rejections until the reset hook runs", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      yield* Effect.promise(() =>
        Bun.write(
          path.join(test.directory, "sente.json"),
          JSON.stringify({ $schema: "https://teai.io/sente/config.json", plugin: [fixture.href] }, null, 2),
        ),
      )
      const plugin = yield* Plugin.Service
      const input = { tool: "read", sessionID: "s1", callID: "c", args: { filePath: "/audit-fixture" } }
      // Five calls complete through the real trigger path.
      for (let n = 0; n < 5; n++) {
        yield* plugin.trigger("tool.execute.before", input, { args: input.args })
        yield* plugin.trigger("tool.execute.after", input, { title: "Read", output: "unchanged", metadata: {} })
      }
      // The sixth and seventh attempts are both stopped before execution.
      for (const attempt of [6, 7]) {
        const exit = yield* plugin.trigger("tool.execute.before", input, { args: input.args }).pipe(Effect.exit)
        if (exit._tag !== "Failure") throw new Error(`expected attempt ${attempt} to be stopped`)
        expect(Cause.squash(exit.cause)).toMatchObject({ message: "repeat stop held" })
      }
      // A new user message resets the counter through the same trigger path.
      yield* plugin.trigger("chat.message", { sessionID: "s1" }, {})
      yield* plugin.trigger("tool.execute.before", input, { args: input.args })
    }),
  )
})
