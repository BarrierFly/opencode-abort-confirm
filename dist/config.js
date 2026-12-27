/**
 * Plugin options.
 *
 * Every value coming from `ctx.options` is treated as untrusted: fields are
 * narrowed explicitly and malformed values are reported on stderr and replaced
 * with the default instead of crashing the plugin.
 */
import { DEFAULT_LAST_ATTEMPT } from "./constants.js";
export const LANGUAGES = ["en", "zh-CN"];
export const DEFAULT_LANGUAGE = "en";
export const DEFAULT_TIMEOUT_MS = 0;
export function resolveConfig(options) {
    const input = isRecord(options) ? options : {};
    const warnings = [];
    let enabled = true;
    if (input.enabled !== undefined) {
        if (typeof input.enabled === "boolean")
            enabled = input.enabled;
        else
            warnings.push("enabled must be a boolean; using true");
    }
    let language = DEFAULT_LANGUAGE;
    if (input.language !== undefined) {
        const raw = input.language;
        const normalized = typeof raw === "string" ? normalizeLanguage(raw) : undefined;
        if (normalized)
            language = normalized;
        else
            warnings.push(`language must be one of ${LANGUAGES.join(", ")}; using ${DEFAULT_LANGUAGE}`);
    }
    let timeoutMs = DEFAULT_TIMEOUT_MS;
    if (input.timeoutMs !== undefined) {
        const raw = input.timeoutMs;
        if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0)
            timeoutMs = Math.floor(raw);
        else
            warnings.push(`timeoutMs must be a non-negative number; using ${DEFAULT_TIMEOUT_MS}`);
    }
    let lastAttempt = DEFAULT_LAST_ATTEMPT;
    if (input.lastAttempt !== undefined) {
        const raw = input.lastAttempt;
        if (typeof raw === "number" && Number.isInteger(raw) && raw >= 2 && raw <= 1000)
            lastAttempt = raw;
        else
            warnings.push(`lastAttempt must be an integer between 2 and 1000; using ${DEFAULT_LAST_ATTEMPT}`);
    }
    let includeVariants = true;
    if (input.includeVariants !== undefined) {
        if (typeof input.includeVariants === "boolean")
            includeVariants = input.includeVariants;
        else
            warnings.push("includeVariants must be a boolean; using true");
    }
    return {
        config: { enabled, language, timeoutMs, lastAttempt, includeVariants },
        warnings,
    };
}
function normalizeLanguage(raw) {
    const lower = raw.trim().toLowerCase();
    if (lower === "en" || lower === "english")
        return "en";
    if (lower === "zh-cn" || lower === "zh_cn" || lower === "zh" || lower === "zh-hans" || lower === "chinese")
        return "zh-CN";
    return undefined;
}
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
