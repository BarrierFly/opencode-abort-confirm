/**
 * opencode-abort-confirm — server entry.
 *
 * When a session of any agent (main or subagent) is about to abort with an
 * error, this plugin holds it and asks the user what to do: continue as-is,
 * continue on another model, or stop. A stopped subagent reports to its parent
 * as OpenCode normally does; a held or continued one does not. See README.md
 * for the behaviour and its limits.
 */
import { Plugin } from "@opencode/plugin";
declare const _default: Plugin.Plugin;
export default _default;
