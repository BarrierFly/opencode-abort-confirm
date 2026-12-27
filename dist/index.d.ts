/**
 * opencode-abort-confirm — server entry.
 *
 * When a session of any agent (main or subagent) is about to abort with an
 * error, this plugin holds it and asks the user what to do: continue as-is,
 * continue on another model, or stop. A subagent that stops may report back
 * to its parent session as usual, or not. See README.md for the behaviour
 * and its limits.
 */
import { Plugin } from "@opencode/plugin";
declare const _default: Plugin.Plugin;
export default _default;
