/**
 * opencode-abort-confirm — TUI entry.
 *
 * The server entry asks through a session form. When the user chooses
 * "continue with another model", this part opens OpenCode's own searchable
 * select dialog with the models the TUI already knows and switches the held
 * session's model. Without this part the user switches the model themselves
 * (for example with /model); the server entry continues once the session's
 * model changes.
 *
 * Every TUI that saw the form opens its own picker. As soon as one window
 * handles it — or the session moves on for any other reason — the other
 * pickers close themselves without deciding anything new.
 *
 * The module imports nothing at runtime besides its own files: the TUI loads
 * it in-process and only requires a `{ id, setup }` default export.
 */
import type { Context } from "@opencode/plugin/tui/context";
declare const _default: {
    id: string;
    setup(ctx: Context): Promise<(() => void) | undefined>;
};
export default _default;
