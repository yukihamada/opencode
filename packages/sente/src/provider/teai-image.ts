import type { ModelsDev } from "@sente-ai/core/models-dev"

/**
 * teai's model list in the config carries no `modalities`, so every teai model counted as text only:
 * from 2026-12-07 to 12-21 the read tool refused 968 images and accepted none, although the models take
 * them. Fill the gap here, and only where an image is known to work. Letting one through to a route that
 * cannot take it is worse than refusing: it stays in the history and fails every later request.
 */

/**
 * teai's own router names, which no catalog lists. Each one read an image and then went on calling tools on
 * 2026-12-21. `fast` is left out: with an image it answers 404 "model not available at this provider".
 */
const ROUTERS = new Set(["auto", "balanced", "cheap", "code", "default", "lux", "max"])

/**
 * Once a conversation holds an image, teai silently answers these with gpt-4o-mini (seen with
 * deepseek/deepseek-v4.1-flash-1017), so the session would go on with a much weaker model.
 */
const SWAPPED = /deepseek|groq|llama|minimax|nemotron/i

/** `openrouter` is the models.dev entry for OpenRouter: teai uses the same model ids. */
export function acceptsImage(modelID: string, openrouter: ModelsDev.Provider | undefined) {
  const id = modelID.replace(/^teai\//, "")
  if (ROUTERS.has(id)) return true
  if (SWAPPED.test(id)) return false
  if (!openrouter || !Object.hasOwn(openrouter.models, id)) return false
  return openrouter.models[id].modalities?.input.includes("image") ?? false
}

export * as TeaiImage from "./teai-image"
