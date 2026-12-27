/**
 * Plugin options.
 *
 * Every value coming from `ctx.options` is treated as untrusted: fields are
 * narrowed explicitly and malformed values are reported on stderr and replaced
 * with the default instead of crashing the plugin.
 */
export type Language = "en" | "zh-CN";
export declare const LANGUAGES: readonly Language[];
export declare const DEFAULT_LANGUAGE: Language;
export declare const DEFAULT_TIMEOUT_MS = 0;
export interface Config {
    /** `false` loads the plugin without registering anything. */
    enabled: boolean;
    /** Language of the dialog labels and of the notes the plugin injects. */
    language: Language;
    /**
     * How long a dialog may stay unanswered before the plugin lets the session
     * end as it would have without the plugin. `0` waits forever, which is the
     * point of the plugin in interactive use. Set a value for unattended runs.
     */
    timeoutMs: number;
    /**
     * The retry-hook attempt number from which the plugin treats the step as
     * "about to be given up" even though OpenCode still schedules one more
     * attempt. 11 is the last hook call of OpenCode 2.6.x's general retry
     * policy, which retries ten times.
     */
    lastAttempt: number;
    /** Whether the TUI model picker lists reasoning variants as separate entries. */
    includeVariants: boolean;
}
export interface ResolvedConfig {
    config: Config;
    warnings: string[];
}
export declare function resolveConfig(options: unknown): ResolvedConfig;
