/**
 * The dialog: form fields, metadata and answer parsing.
 *
 * The dialog is an OpenCode session form with one field, which chooses the
 * action. The form is also the transport the TUI entry hooks into: it
 * recognises the plugin's forms by `metadata[MARKER]`.
 */

import { ERROR_SUMMARY_MAX } from "./constants.ts"
import { formatModelRef } from "./model.ts"
import { ACTION_CONTINUE, ACTION_CONTINUE_MODEL, ACTION_STOP, FIELD_ACTION, FORM_KIND, MARKER, PHASE_ASKING } from "./shared.ts"
import type { Action } from "./shared.ts"
import type { Strings } from "./strings.ts"
import type { FormStringField, FormValue, ModelRef, SessionErrorInfo } from "./types.ts"

export interface FormInput {
  isChild: boolean
  error: SessionErrorInfo
  model?: ModelRef
  title?: string
  agent?: string
}

export function buildFormFields(input: { isChild: boolean; model?: ModelRef }, t: Strings): FormStringField[] {
  const model = formatModelRef(input.model)
  return [
    {
      key: FIELD_ACTION,
      title: t.actionTitle,
      type: "string",
      required: true,
      options: [
        { value: ACTION_CONTINUE, label: t.continueLabel, description: t.continueDescription(model) },
        { value: ACTION_CONTINUE_MODEL, label: t.continueModelLabel, description: t.continueModelDescription },
        { value: ACTION_STOP, label: t.stopLabel, description: input.isChild ? t.stopDescriptionChild : t.stopDescriptionMain },
      ],
    },
  ]
}

/** Form metadata: the marker the TUI entry looks for, and the message the TUI shows above the fields. */
export function buildFormMetadata(input: FormInput, t: Strings): Record<string, unknown> {
  return {
    [MARKER]: { kind: FORM_KIND, phase: PHASE_ASKING, child: input.isChild },
    message: dialogMessage(input, t),
  }
}

export function dialogMessage(input: FormInput, t: Strings): string {
  const lines = [`${t.errorLabel}: ${errorSummary(input.error)}`]
  const facts: string[] = []
  const title = input.title?.trim()
  if (title) facts.push(title)
  facts.push(input.isChild ? t.subagent : t.mainAgent)
  if (input.agent) facts.push(`${input.agent}`)
  if (input.model) facts.push(`${t.modelLabel} ${formatModelRef(input.model)}`)
  lines.push(facts.join(" · "))
  return lines.join("\n")
}

/**
 * Reads the reply. Returns `undefined` when the reply names no action; the
 * caller treats that as stop, the action OpenCode would take without the
 * plugin.
 */
export function parseAnswer(answer: Record<string, FormValue | undefined> | undefined): Action | undefined {
  if (!answer) return undefined
  const action = answer[FIELD_ACTION]
  if (action === ACTION_CONTINUE) return ACTION_CONTINUE
  if (action === ACTION_CONTINUE_MODEL) return ACTION_CONTINUE_MODEL
  if (action !== ACTION_STOP) return undefined
  return ACTION_STOP
}

/** One line with the error's type, status and message, cut to a length the dialog can show. */
export function errorSummary(error: SessionErrorInfo | undefined): string {
  if (!error) return "unknown error"
  const parts = [error.type].filter((part) => typeof part === "string" && part.length > 0)
  if (typeof error.status === "number") parts.push(`HTTP ${error.status}`)
  const message = (error.message ?? "").replace(/\s+/g, " ").trim()
  const head = parts.join(" · ")
  const text = head && message ? `${head}: ${message}` : head || message || "unknown error"
  if (text.length <= ERROR_SUMMARY_MAX) return text
  return Array.from(text).slice(0, ERROR_SUMMARY_MAX - 1).join("") + "…"
}
