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

import { MARKER, MODEL_FALLBACK_KEY } from "./shared.ts"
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
    // Plugin-injected triggers/notices at the tail are skipped while scanning:
    // they carry no new user input, so a report before them still belongs to
    // the same step. They stay in the output for their own hook to handle.
    let index = result.length - 1
    let rewritten: RequestMessage[] | undefined
    while (index >= 0) {
      const message = result[index]
      const childID = reportChildID(message)
      if (childID !== undefined && deferred.has(childID)) {
        if (!rewritten) rewritten = result.slice()
        rewritten[index] = { ...message, content: [{ type: "text", text: placeholder }] }
        index--
        continue
      }
      if (isSyntheticNotice(message)) {
        index--
        continue
      }
      break
    }
    if (rewritten) return rewritten
  }
  return result === messages ? undefined : result
}

/**
 * Whether a message is a plugin-injected synthetic trigger/notice rather than
 * new user input. Deliberately a whitelist: only our own marker, the
 * model-fallback metadata marker, and OpenCode's own synthetic shapes qualify.
 * A metadata flag from any other plugin, or a loose top-level flag, is treated
 * as real input so a third party's real message is never skipped.
 */
function isSyntheticNotice(message: RequestMessage): boolean {
  if (isTrigger(message)) return true
  if (message.role === "assistant") return false
  if (message.type === "synthetic") return true
  const metadata = message.metadata
  if (!isRecord(metadata)) return false
  if (metadata.synthetic === true || isRecord(metadata.synthetic)) return true
  if (metadata.source === "synthetic") return true
  if (isRecord(metadata[MARKER])) return true
  const fallback = metadata[MODEL_FALLBACK_KEY]
  return isRecord(fallback) && (fallback.trigger === true || fallback.notice === true)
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
