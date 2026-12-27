/**
 * Rewrites of the model-visible context done in the `context` and
 * `compaction` hooks:
 *
 * - The synthetic messages the plugin admits to re-run a failed step are
 *   removed, so the model sees exactly the request that failed.
 * - A subagent failure report the user chose not to return is replaced, for
 *   the step it triggers, by a short note that ends the parent's turn. The
 *   report stays in the parent's history and is shown as soon as any later
 *   input starts a step.
 */

import { MARKER } from "./shared.ts"
import type { RequestMessage } from "./types.ts"

/** Whether the message is a trigger the plugin admitted to resume a session. */
export function isTrigger(message: RequestMessage): boolean {
  return markerOf(message)?.trigger === true
}

/** The child session a `<background-result kind="subagent">` report came from, if the message is one. */
export function reportChildID(message: RequestMessage): string | undefined {
  const metadata = message.metadata
  if (!isRecord(metadata) || metadata.source !== "subagent") return undefined
  return typeof metadata.childID === "string" && metadata.childID.length > 0 ? metadata.childID : undefined
}

export interface ContextRewriteOptions {
  /**
   * Drop the trailing assistant message left by a failed step whose partial
   * output is stored (output-limit and empty-response exhaustion). Only applies
   * when this context carries a resume trigger.
   */
  readonly stripFailedResponse?: boolean
}

/**
 * Applies the rewrites. Returns the new array when something changed and
 * `undefined` when the input can be used as is.
 */
export function applyContext(
  messages: RequestMessage[],
  deferred: ReadonlySet<string>,
  placeholder: string,
  options?: ContextRewriteOptions,
): RequestMessage[] | undefined {
  if (!Array.isArray(messages)) return undefined
  const hadTrigger = messages.some(isTrigger)
  let result = hadTrigger ? messages.filter((message) => !isTrigger(message)) : messages
  if (hadTrigger && options?.stripFailedResponse) {
    // OpenCode stores the truncated/empty assistant message of the failed step
    // and would send it back to the model. The failed request did not contain
    // it, so continuing drops it and re-sends the request that failed.
    const last = result[result.length - 1]
    if (last?.role === "assistant") result = result.slice(0, -1)
  }
  if (deferred.size > 0 && result.length > 0) {
    // Every report of a deferred child at the tail of the context is set aside,
    // so two subagents stopped without a return are both kept from the parent.
    let end = result.length
    while (end > 0) {
      const childID = reportChildID(result[end - 1])
      if (childID === undefined || !deferred.has(childID)) break
      end--
    }
    if (end !== result.length) {
      const head = result.slice(0, end)
      const tail = result.slice(end).map((message) => ({ ...message, content: placeholder }))
      return [...head, ...tail]
    }
  }
  return result === messages ? undefined : result
}

function markerOf(message: RequestMessage): Record<string, unknown> | undefined {
  const metadata = message.metadata
  if (!isRecord(metadata)) return undefined
  const marker = metadata[MARKER]
  return isRecord(marker) ? marker : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
