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
import type { RequestMessage } from "./types.js";
/** Whether the message is a trigger the plugin admitted to resume a session. */
export declare function isTrigger(message: RequestMessage): boolean;
/** The child session a `<background-result kind="subagent">` report came from, if the message is one. */
export declare function reportChildID(message: RequestMessage): string | undefined;
export interface ContextRewriteOptions {
    /**
     * Drop the trailing assistant message left by a failed step whose partial
     * output is stored (output-limit and empty-response exhaustion). Only applies
     * when this context carries a resume trigger.
     */
    readonly stripFailedResponse?: boolean;
}
/**
 * Applies the rewrites. Returns the new array when something changed and
 * `undefined` when the input can be used as is.
 */
export declare function applyContext(messages: RequestMessage[], deferred: ReadonlySet<string>, placeholder: string, options?: ContextRewriteOptions): RequestMessage[] | undefined;
