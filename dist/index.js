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
import { createController } from "./controller.js";
import { resolveConfig } from "./config.js";
import { EVENT_TYPES, PLUGIN_ID } from "./shared.js";
import { strings } from "./strings.js";
const LOG_PREFIX = PLUGIN_ID;
export default Plugin.define({
    id: PLUGIN_ID,
    async setup(ctx) {
        const { config, warnings } = resolveConfig(ctx?.options);
        const log = (message) => console.error(`${LOG_PREFIX}: ${message}`);
        for (const warning of warnings)
            log(warning);
        if (!config.enabled)
            return;
        if (typeof ctx?.session?.form?.create !== "function" || typeof ctx?.session?.hook !== "function") {
            // Session forms arrived after 2.2; without them there is nothing to ask with.
            log("session forms or hooks are not available in this OpenCode version; the plugin stays inactive (OpenCode 2.6.x is required)");
            return;
        }
        const controller = createController({
            config,
            strings: strings(config.language),
            session: ctx.session,
            ...(ctx.location?.directory ? { directory: ctx.location.directory } : {}),
            log,
        });
        const registrations = [];
        async function register(name, callback) {
            try {
                const registration = await ctx.session.hook(name, async (event) => {
                    try {
                        await callback(event);
                    }
                    catch (error) {
                        // A hook that fails must leave OpenCode's own decision in place.
                        log(`${name} hook failed: ${describe(error)}`);
                    }
                });
                if (registration)
                    registrations.push(registration);
            }
            catch (error) {
                log(`could not register the ${name} hook: ${describe(error)}`);
            }
        }
        // The hold: asks before the step gives up.
        await register("retry", (event) => controller.handleRetry(event));
        // Strips the plugin's resume triggers and sets aside deferred subagent reports.
        await register("context", (event) => controller.handleContext(event));
        await register("compaction", (event) => controller.handleContext(event));
        // The reactive path, form replies and the signals that unblock a hold.
        const abort = new AbortController();
        let loop;
        if (typeof ctx?.event?.subscribe === "function") {
            const subscribe = ctx.event.subscribe.bind(ctx.event);
            loop = (async () => {
                let attempt = 0;
                while (!abort.signal.aborted) {
                    try {
                        const iterator = subscribe({
                            types: [...EVENT_TYPES],
                            signal: abort.signal,
                        });
                        for await (const event of iterator) {
                            if (abort.signal.aborted)
                                break;
                            attempt = 0;
                            try {
                                await controller.handleEvent(event);
                            }
                            catch (error) {
                                log(`failed to handle ${event?.type ?? "event"}: ${describe(error)}`);
                            }
                        }
                        if (abort.signal.aborted)
                            break;
                        log("event subscription ended; resubscribing");
                    }
                    catch (error) {
                        if (abort.signal.aborted)
                            break;
                        const reason = describe(error);
                        log(attempt === 0 ? `could not subscribe to events: ${reason}; retrying` : `event subscription stopped: ${reason}; resubscribing`);
                    }
                    attempt += 1;
                    await wait(Math.min(5_000, 100 * 2 ** Math.min(attempt - 1, 6)), abort.signal);
                }
            })();
        }
        else {
            log("event API unavailable; failures that bypass the retry hook are not handled");
        }
        return async () => {
            await controller.dispose();
            abort.abort();
            if (loop)
                await loop;
            for (const registration of registrations) {
                try {
                    await registration.dispose?.();
                }
                catch (error) {
                    log(`failed to dispose a hook: ${describe(error)}`);
                }
            }
            registrations.length = 0;
        };
    },
});
function describe(error) {
    if (error instanceof Error)
        return error.message;
    return String(error);
}
/** Sleeps for `ms`, resolving early when the signal aborts. */
function wait(ms, signal) {
    return new Promise((resolve) => {
        if (signal.aborted)
            return resolve();
        let timer;
        const done = () => {
            clearTimeout(timer);
            signal.removeEventListener("abort", done);
            resolve();
        };
        timer = setTimeout(done, ms);
        signal.addEventListener("abort", done, { once: true });
    });
}
