/**
 * Shared limits and timing values used by the plugin.
 */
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
