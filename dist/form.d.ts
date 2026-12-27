/**
 * The dialog: form fields, metadata and answer parsing.
 *
 * The dialog is an OpenCode session form. Its first field chooses the action;
 * a subagent gets a second field, shown only for "stop", choosing between a
 * normal return and no return. The form is also the transport the TUI entry
 * hooks into: it recognises the plugin's forms by `metadata[MARKER]`.
 */
import type { Strings } from "./strings.js";
import type { FormStringField, FormValue, ModelRef, SessionErrorInfo } from "./types.js";
export type Answer = {
    action: "continue";
} | {
    action: "continue-model";
} | {
    action: "stop";
    stopMode: "return" | "noreturn";
};
export interface FormInput {
    isChild: boolean;
    error: SessionErrorInfo;
    model?: ModelRef;
    title?: string;
    agent?: string;
}
export declare function buildFormFields(input: {
    isChild: boolean;
    model?: ModelRef;
}, t: Strings): FormStringField[];
/** Form metadata: the marker the TUI entry looks for, and the message the TUI shows above the fields. */
export declare function buildFormMetadata(input: FormInput, t: Strings): Record<string, unknown>;
export declare function dialogMessage(input: FormInput, t: Strings): string;
/**
 * Reads the reply. Unknown or missing values fall back to the action OpenCode
 * would take without the plugin: stop, and for a subagent a normal return.
 * Returns `undefined` when the reply names no action at all.
 */
export declare function parseAnswer(answer: Record<string, FormValue | undefined> | undefined, isChild: boolean): Answer | undefined;
/** One line with the error's type, status and message, cut to a length the dialog can show. */
export declare function errorSummary(error: SessionErrorInfo | undefined): string;
