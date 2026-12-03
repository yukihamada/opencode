export * as PermissionV1 from "./permission"

import { Schema } from "effect"
export * from "@sente-ai/schema/permission-v1"
import { ID } from "@sente-ai/schema/permission-v1"

export class RejectedError extends Schema.TaggedErrorClass<RejectedError>()("PermissionRejectedError", {}) {
  override get message() {
    return "The user rejected permission to use this specific tool call."
  }
}

export class CorrectedError extends Schema.TaggedErrorClass<CorrectedError>()("PermissionCorrectedError", {
  feedback: Schema.String,
}) {
  override get message() {
    return `The user rejected permission to use this specific tool call with the following feedback: ${this.feedback}`
  }
}

export class DeniedError extends Schema.TaggedErrorClass<DeniedError>()("PermissionDeniedError", {
  ruleset: Schema.Any,
  permission: Schema.optional(Schema.String),
  pattern: Schema.optional(Schema.String),
}) {
  override get message() {
    // This text goes back to the model on every denial, so name only the denied target and the
    // deciding rule. Dumping the whole ruleset cost thousands of tokens per denial and still led
    // models to retry the same path through other tools.
    if (this.permission !== undefined && this.pattern !== undefined)
      return `The user has specified a rule which prevents you from using this specific tool call: ${this.permission} "${this.pattern}" is denied by the rule ${JSON.stringify(this.ruleset)}. Do not retry it, and do not reach the same target through another tool or command; it will be denied again. Continue without it, or report it as blocked.`
    return `The user has specified a rule which prevents you from using this specific tool call. Here are some of the relevant rules ${JSON.stringify(this.ruleset)}`
  }
}

export class NotFoundError extends Schema.TaggedErrorClass<NotFoundError>()("Permission.NotFoundError", {
  requestID: ID,
}) {}

export type Error = DeniedError | RejectedError | CorrectedError
