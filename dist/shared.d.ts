/**
 * Constants shared by the server entry (`./index.ts`) and the TUI entry
 * (`./tui.ts`). The TUI part recognises the server part's forms and signals
 * it through session metadata, so both must agree on these keys.
 */
/** Plugin id used by both entry points. */
export declare const PLUGIN_ID = "abort-confirm";
/** Metadata key that marks the plugin's own forms, triggers and signals. */
export declare const MARKER = "abort-confirm";
/**
 * Session metadata key where model-fallback publishes its reactive handoff
 * claim, `{ claim: { state: "switching" | "declined", at: number } }`.
 */
export declare const MODEL_FALLBACK_KEY = "model-fallback";
/** Value of `form.metadata[MARKER].kind`. */
export declare const FORM_KIND = "session-aborted";
/** Text of the synthetic message that re-runs a failed step. The `context` hook strips it before the model sees it. */
export declare const TRIGGER_TEXT = "[abort-confirm] resume";
/** Form field key; the dialog has the one field. */
export declare const FIELD_ACTION = "action";
/** Values of the `action` field. Stopping a subagent reports to its parent as OpenCode normally does. */
export declare const ACTION_CONTINUE = "continue";
export declare const ACTION_CONTINUE_MODEL = "continue-model";
export declare const ACTION_STOP = "stop";
export type Action = typeof ACTION_CONTINUE | typeof ACTION_CONTINUE_MODEL | typeof ACTION_STOP;
/**
 * Server-side state machine of the interaction, mirrored in `form.metadata[MARKER]`
 * so a client can tell which phase a form belongs to.
 */
export declare const PHASE_ASKING = "asking";
export declare const PHASE_AWAITING_MODEL = "awaiting-model";
export declare const PHASE_PARKED = "parked";
/**
 * Key under `session.metadata[MARKER]` through which the TUI entry reports a
 * decision the form cannot express: the user dismissed the model picker
 * (continue on the original model) or picked the model already in use.
 */
export declare const DECISION_CONTINUE = "continue";
/** The events the server entry subscribes to. */
export declare const EVENT_TYPES: readonly ["form.replied", "form.cancelled", "session.execution.started", "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted", "session.retry.scheduled", "session.step.started", "session.step.failed", "session.step.ended", "session.model.selected", "session.metadata.updated", "session.inbox.enqueued", "session.deleted"];
