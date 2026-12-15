import type { Plugin } from "@sente-ai/plugin"

// A stateful hook fixture for testing trigger delivery, not the distributed repeat policy.
const repeatStop: Plugin = async () => {
  const completed = new Map<string, number>()
  return {
    "tool.execute.after": async ({ sessionID }) => {
      completed.set(sessionID, (completed.get(sessionID) ?? 0) + 1)
    },
    "tool.execute.before": async ({ sessionID }) => {
      if ((completed.get(sessionID) ?? 0) >= 5) throw new Error("repeat stop held")
    },
    "chat.message": async ({ sessionID }) => {
      completed.delete(sessionID)
    },
  }
}

export default repeatStop
