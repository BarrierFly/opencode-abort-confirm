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

/**
 * Applies both rewrites. Returns the new array when something changed and
 * `undefined` when the input can be used as is.
 */
export function applyContext(
  messages: RequestMessage[],
  deferred: ReadonlySet<string>,
  placeholder: string,
): RequestMessage[] | undefined {
  if (!Array.isArray(messages)) return undefined
  const result = messages.some(isTrigger) ? messages.filter((message) => !isTrigger(message)) : messages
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
