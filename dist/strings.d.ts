/**
 * User-facing strings. The dialog labels, the notes the plugin injects into a
 * model's context and the TUI model picker are available in English and
 * Simplified Chinese.
 */
import type { Language } from "./config.js";
import { formatModelRef } from "./model.js";
export interface Strings {
    /** Title of the dialog. */
    formTitle: string;
    /** Label for the failing session in the dialog message. */
    mainAgent: string;
    subagent: string;
    /** Prefix of the error summary in the dialog message. */
    errorLabel: string;
    modelLabel: string;
    /** Title of the action field. */
    actionTitle: string;
    continueLabel: string;
    /** `model` is `provider/model` of the model that failed. */
    continueDescription: (model: string) => string;
    continueModelLabel: string;
    /** Shown under "continue with another model"; explains the picker that follows. */
    continueModelDescription: string;
    stopLabel: string;
    stopDescriptionMain: string;
    /** Says that the subagent reports the failure to its parent as OpenCode normally does. */
    stopDescriptionChild: string;
    /**
     * Replaces a subagent report in the parent's context for the step the
     * report itself triggers, so the parent does not act on it yet.
     */
    placeholder: string;
    /** Description of the synthetic message that re-runs a failed step. */
    triggerDescription: string;
    /** Cancellation note left when the plugin closes its own dialog. */
    cancelledMessage: string;
    /** TUI model picker. */
    pickerTitle: string;
    pickerPlaceholder: string;
    pickerCancelled: string;
    pickerSwitched: (model: string) => string;
}
export declare function strings(language: Language): Strings;
/** `provider/model` or `provider/model#variant`. */
export { formatModelRef };
