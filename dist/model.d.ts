/** Model reference helpers shared by the server and TUI entries. */
import type { ModelRef } from "./types.js";
export declare function toRef(value: unknown): ModelRef | undefined;
/** An unset variant and the explicit "default" variant are the same selection, matching OpenCode. */
export declare function sameRef(a: ModelRef | undefined, b: ModelRef | undefined): boolean;
/** `provider/model` or `provider/model#variant`. */
export declare function formatModelRef(ref: ModelRef | undefined): string;
