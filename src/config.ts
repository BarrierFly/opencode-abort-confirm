/**
 * Plugin options.
 *
 * Every value coming from `ctx.options` is treated as untrusted: fields are
 * narrowed explicitly and malformed values are reported on stderr and replaced
 * with the default instead of crashing the plugin.
 */

import { DEFAULT_LAST_ATTEMPT } from "./constants.ts"

export type Language = "en" | "zh-CN"

export const LANGUAGES: readonly Language[] = ["en", "zh-CN"]

export const DEFAULT_LANGUAGE: Language = "en"
export const DEFAULT_TIMEOUT_MS = 0

export interface Config {
  /** `false` loads the plugin without registering anything. */
  enabled: boolean
  /** Language of the dialog labels and of the notes the plugin injects. */
  language: Language
  /**
   * How long a dialog may stay unanswered before the plugin lets the session
   * end as it would have without the plugin. `0` waits forever, which is the
   * point of the plugin in interactive use. Set a value for unattended runs.
   */
  timeoutMs: number
  /**
   * The retry-hook attempt number from which the plugin treats the step as
   * "about to be given up" even though OpenCode still schedules one more
   * attempt. 11 is the last hook call of OpenCode 2.6.x's general retry
   * policy, which retries ten times.
   */
  lastAttempt: number
  /** Whether the TUI model picker lists reasoning variants as separate entries. */
  includeVariants: boolean
}

export interface ResolvedConfig {
  config: Config
  warnings: string[]
}

export function resolveConfig(options: unknown): ResolvedConfig {
  const input = isRecord(options) ? options : {}
  const warnings: string[] = []

  let enabled = true
  if (input.enabled !== undefined) {
    if (typeof input.enabled === "boolean") enabled = input.enabled
    else warnings.push("enabled must be a boolean; using true")
  }

  let language = DEFAULT_LANGUAGE
  if (input.language !== undefined) {
    const raw = input.language
    const normalized = typeof raw === "string" ? normalizeLanguage(raw) : undefined
    if (normalized) language = normalized
    else warnings.push(`language must be one of ${LANGUAGES.join(", ")}; using ${DEFAULT_LANGUAGE}`)
  }

  let timeoutMs = DEFAULT_TIMEOUT_MS
  if (input.timeoutMs !== undefined) {
    const raw = input.timeoutMs
    if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) timeoutMs = Math.floor(raw)
    else warnings.push(`timeoutMs must be a non-negative number; using ${DEFAULT_TIMEOUT_MS}`)
  }

  let lastAttempt = DEFAULT_LAST_ATTEMPT
  if (input.lastAttempt !== undefined) {
    const raw = input.lastAttempt
    if (typeof raw === "number" && Number.isInteger(raw) && raw >= 2 && raw <= 1000) lastAttempt = raw
    else warnings.push(`lastAttempt must be an integer between 2 and 1000; using ${DEFAULT_LAST_ATTEMPT}`)
  }

  let includeVariants = true
  if (input.includeVariants !== undefined) {
    if (typeof input.includeVariants === "boolean") includeVariants = input.includeVariants
    else warnings.push("includeVariants must be a boolean; using true")
  }

  return {
    config: { enabled, language, timeoutMs, lastAttempt, includeVariants },
    warnings,
  }
}

function normalizeLanguage(raw: string): Language | undefined {
  const lower = raw.trim().toLowerCase()
  if (lower === "en" || lower === "english") return "en"
  if (lower === "zh-cn" || lower === "zh_cn" || lower === "zh" || lower === "zh-hans" || lower === "chinese") return "zh-CN"
  return undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
