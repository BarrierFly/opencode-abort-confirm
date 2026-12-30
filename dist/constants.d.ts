/**
 * Values that describe OpenCode 2.6.x behaviour the plugin depends on.
 */
/**
 * OpenCode 2.6.x's general retry policy retries a failed model call at most
 * ten times, so the `retry` hook sees attempt numbers 2 through 11. The call
 * with attempt 11 is the last one; a further failure ends the step without
 * consulting the hook again.
 */
export declare const DEFAULT_LAST_ATTEMPT = 11;
/** How often the plugin re-reads a form's state while waiting for a reply. */
export declare const FORM_POLL_MS = 1000;
/**
 * How long a claim published by model-fallback in the session metadata stays
 * fresh. A fresh `switching` claim keeps this plugin from asking; once it
 * expires the claim is treated as absent. Both plugins must agree on this TTL.
 */
export declare const CLAIM_TTL_MS = 30000;
/** Longest error summary placed in the dialog. */
export declare const ERROR_SUMMARY_MAX = 600;
