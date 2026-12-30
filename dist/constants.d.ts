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
 * How long a reactive failure waits for another plugin (model-fallback) to
 * switch the session's model before asking the user. The event stream does not
 * order plugins, so the fallback may start switching a little after the
 * failure event reaches this plugin.
 */
export declare const FALLBACK_WAIT_MS = 1000;
/** How often the session is re-read during the fallback coordination window. */
export declare const FALLBACK_WAIT_POLL_MS = 50;
/** Longest error summary placed in the dialog. */
export declare const ERROR_SUMMARY_MAX = 600;
