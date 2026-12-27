/**
 * Plugin state: one hold per session being asked about, plus the bookkeeping
 * that ties hook calls and events together across a session's executions.
 */
import type { ModelRef, SessionErrorInfo, SessionInfo } from "./types.js";
export type HoldKind = "retry" | "reactive";
export type Phase = "asking" | "awaiting-model" | "parked";
/**
 * What unblocks a hold while it waits:
 * - `model-selected`: the session's model was switched (`session.model.selected`).
 * - `tui-decision`: the TUI entry reported a decision through session metadata.
 * - `prompt`: a user prompt was admitted for the held session.
 * - `abandoned`: the execution ended under the hold (interrupted, deleted, superseded).
 */
export type Signal = "model-selected" | "tui-decision" | "prompt" | "abandoned";
export interface Hold {
    readonly sessionID: string;
    readonly kind: HoldKind;
    readonly error: SessionErrorInfo;
    readonly model?: ModelRef;
    /** Set for a subagent: the session its failure report goes to. */
    readonly parentID?: string;
    readonly isChild: boolean;
    readonly title?: string;
    readonly agent?: string;
    readonly createdAt: number;
    phase: Phase;
    formID?: string;
    readonly signals: SignalBox;
}
export interface State {
    /** Sessions currently held or parked. */
    readonly holds: Map<string, Hold>;
    /**
     * Child sessions whose failure report must be set aside in the parent's
     * context until the parent runs for another reason.
     */
    readonly deferred: Set<string>;
    /**
     * The set-asides that were decided rather than pre-marked: the child failed
     * for good and the user has not stopped it — the dialog is open, the child
     * was continued, or the user moved on. Unlike a pre-mark, which a successful
     * retry of the step clears, these last until the child's next execution ends
     * some other way.
     */
    readonly decided: Set<string>;
    /** Sessions the user stopped; the execution failure that follows must not ask again. */
    readonly released: Set<string>;
    /**
     * Sessions continued after an output-limit or empty-response failure: the
     * trigger-bearing context hook of the resumed execution must drop the failed
     * step's trailing assistant message so the model sees the request that failed.
     */
    readonly stripFailedResponse: Set<string>;
    /** Sessions whose last-attempt hold already fired during the current execution. */
    readonly popped: Set<string>;
}
export declare function createState(): State;
export declare function createHold(state: State, input: {
    sessionID: string;
    kind: HoldKind;
    error: SessionErrorInfo;
    model?: ModelRef;
    session?: SessionInfo;
    now?: number;
}): Hold;
/**
 * A one-consumer queue of signals with a second, non-consuming view that
 * tells when at least one signal is waiting. The dialog wait races on the
 * second view while a form reply is pending, then drains the queue.
 */
export declare class SignalBox {
    private queue;
    private waiter?;
    private tick;
    push(signal: Signal): void;
    /** Resolves once a signal is waiting; stays pending otherwise. */
    arrived(): Promise<void>;
    /** The next signal, buffered or not yet sent. */
    next(): Promise<Signal>;
}
