import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { LayerNode } from "@sente-ai/core/effect/layer-node"
import { TodoWriteTool } from "../../src/tool/todo"
import { Todo } from "../../src/session/todo"
import { Truncate } from "@/tool/truncate"
import { Agent } from "../../src/agent/agent"
import { testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(LayerNode.group([Todo.node, Truncate.node, Agent.node])))

describe("tool.todowrite", () => {
  // The 2026-12-11 daily run spent 6 of 22 model steps on a todowrite call with nothing else
  // (about 25s of 118s, ~470k cached tokens re-read), because "Update status in real time" read as
  // "make a separate call for every status change". The description must ask for todowrite to ride
  // along with the next real tool call instead of taking a turn of its own.
  it.instance("description keeps status updates from taking a turn of their own", () =>
    Effect.gen(function* () {
      const info = yield* TodoWriteTool
      const todo = yield* info.init()
      expect(todo.description).toContain("Never spend a turn on todowrite alone")
      expect(todo.description).toContain("same response as the next tool call")
      expect(todo.description).not.toContain("in real time")
    }),
  )
})
