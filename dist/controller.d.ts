/**
 * The server-side logic, written against a small `Deps` surface so it can be
 * driven by a fake OpenCode context in tests.
 *
 * Two entry points ask the user:
 *
 * 1. The session `retry` hook. It runs inside the failing step before the
 *    execution ends. Holding there keeps the session busy, so a subagent
 *    reports nothing to its parent until the user decides. The hook asks
 *    only when OpenCode gives up (`decision.retry === false`), never while
 *    OpenCode or an earlier plugin still schedules a retry.
 * 2. `session.execution.failed`, for failures that never reach the hook
 *    (output-limit and empty-response exhaustion, compaction failures,
 *    certificate errors, a spent retry budget). The execution has ended by
 *    then; "continue" starts a new execution that reproduces the failed
 *    request, and a subagent's report is set aside in the parent's context.
 *    A provider failure is first handed to model-fallback through the claim it
 *    publishes in the session metadata. The claim is the only evidence of a
 *    takeover: the session's model having changed is not one, since a manual
 *    switch or a global fallback of another session moves models without
 *    waking this session. So a hidden wait ends in a new execution (nothing
 *    more to ask), or in the dialog when the claim is declined or expires.
 *
 * Event handling never awaits a dialog: the event loop must keep serving
 * other sessions while one dialog is open. It does await session reads, and
 * the session can move on meanwhile; every write that follows such an await
 * is checked against the session's lifecycle first, so a late handler never
 * reinstates a set-aside that a newer execution has already ended.
 */
import type { Config } from "./config.js";
import type { Strings } from "./strings.js";
import { type State } from "./state.js";
import type { ContextEvent, DomainEvent, FormDomain, FormState, RetryEvent, SessionDomain } from "./types.js";
export type Outcome = {
    type: "continue";
}
/** OpenCode's own path: the execution ends with the error and a subagent reports to its parent as usual. */
 | {
    type: "stop";
}
/** A prompt arrived for a parked session: give the failed step up so the prompt runs. */
 | {
    type: "released-by-prompt";
}
/** The execution ended under the dialog. */
 | {
    type: "abandoned";
}
/** The dialog went unanswered for `timeoutMs`; treated like a normal stop. */
 | {
    type: "timeout";
}
/** The plugin could not ask; OpenCode's own decision stands. */
 | {
    type: "error";
};
export interface Deps {
    readonly config: Config;
    readonly strings: Strings;
    readonly session: SessionDomain & {
        readonly form: FormDomain;
    };
    /** Directory of the location this plugin instance serves; events of other locations are ignored. */
    readonly directory?: string;
    readonly log: (message: string) => void;
    readonly now?: () => number;
    readonly pollMs?: number;
}
export interface Controller {
    readonly state: State;
    handleRetry(event: RetryEvent): Promise<void>;
    handleContext(event: ContextEvent): void;
    handleEvent(event: DomainEvent): Promise<void>;
    /** Resolves the reply of a dialog created by this controller; exposed for tests. */
    replyForm(formID: string, state: FormState): void;
    /** Sessions with a dialog open or parked. */
    pending(): string[];
    dispose(): Promise<void>;
}
export declare function createController(deps: Deps): Controller;
/**
 * Compares directories the way the platform does: Windows paths (drive-letter
 * or UNC) and all paths on Windows are compared case-insensitively, with
 * backslashes folded to slashes and trailing separators removed. Kept in step
 * with model-fallback's normalizer: a drive root such as `C:` and `C:\` both
 * canonicalize to `C:/`, and UNC paths keep their `//host/share` form.
 */
export declare function normalizeDirectory(directory: string): string;
