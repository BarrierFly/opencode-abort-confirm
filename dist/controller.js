/**
 * The server-side logic, written against a small `Deps` surface so it can be
 * driven by a fake OpenCode context in tests.
 *
 * Two entry points ask the user:
 *
 * 1. The session `retry` hook. It runs inside the failing step before the
 *    execution ends. Holding there keeps the session busy, so a subagent
 *    reports nothing to its parent until the user decides. The hook asks
 *    when OpenCode gives up (`decision.retry === false`) or on the last
 *    attempt its retry policy still schedules.
 * 2. `session.execution.failed`, for failures that never reach the hook
 *    (output-limit and empty-response exhaustion, compaction failures,
 *    certificate errors, a spent retry budget). The execution has ended by
 *    then; "continue" starts a new execution that reproduces the failed
 *    request, and a subagent's report is set aside in the parent's context.
 *
 * Event handling never awaits a dialog: the event loop must keep serving
 * other sessions while one dialog is open.
 */
import { FALLBACK_WAIT_MS, FALLBACK_WAIT_POLL_MS, FORM_POLL_MS } from "./constants.js";
import { buildFormFields, buildFormMetadata, parseAnswer } from "./form.js";
import { sameRef, toRef } from "./model.js";
import { applyContext, isTrigger } from "./report.js";
import { MARKER, PHASE_AWAITING_MODEL, PHASE_PARKED, TRIGGER_TEXT } from "./shared.js";
import { createHold, createState } from "./state.js";
export function createController(deps) {
    const { config, strings: t, session } = deps;
    const log = deps.log;
    const pollMs = deps.pollMs ?? FORM_POLL_MS;
    const fallbackWaitMs = Math.max(0, deps.fallbackWaitMs ?? FALLBACK_WAIT_MS);
    const fallbackPollMs = Math.max(1, deps.fallbackPollMs ?? FALLBACK_WAIT_POLL_MS);
    const state = createState();
    const formWaiters = new Map();
    const timers = new Set();
    /** The model of each session's current (or most recent) step, from `session.step.started`. */
    const stepModels = new Map();
    /** Reactive failures waiting out the model-fallback coordination window. */
    const reactions = new Map();
    let disposed = false;
    // -----------------------------------------------------------------------
    // Helpers
    // -----------------------------------------------------------------------
    async function getSession(sessionID, options) {
        try {
            return await session.get({ sessionID });
        }
        catch (error) {
            if (!options?.quiet)
                log(`could not read session ${sessionID}: ${describe(error)}`);
            return undefined;
        }
    }
    function sleep(ms) {
        return new Promise((resolve) => {
            const timer = setTimeout(() => {
                timers.delete(timer);
                resolve();
            }, ms);
            timers.add(timer);
        });
    }
    /** Resolves after `ms`, or never for `ms <= 0`. Cleared on dispose. */
    function timeout(ms) {
        return ms > 0 ? sleep(ms) : new Promise(() => { });
    }
    /** Cancels the hold's dialog once; a settled or already cancelled dialog is left alone. */
    async function cancelForm(hold) {
        const formID = hold.formID;
        if (!formID)
            return;
        hold.formID = undefined;
        try {
            await session.form.cancel({ sessionID: hold.sessionID, formID, message: t.cancelledMessage });
        }
        catch (error) {
            log(`could not close the dialog of session ${hold.sessionID}: ${describe(error)}`);
        }
    }
    /**
     * Unblocks a hold whose execution ended: nothing it decides from here on
     * matters, so its dialog is closed and the waiting code returns. A deleted
     * session has nothing left to close, so the dialog is forgotten instead.
     */
    function release(sessionID, options) {
        const hold = state.holds.get(sessionID);
        if (!hold)
            return;
        if (options?.cancel === false)
            hold.formID = undefined;
        else
            void cancelForm(hold);
        hold.signals.push("abandoned");
    }
    /**
     * Sets a child's failure report aside in the parent's context. A pre-mark
     * covers the step that is failing for good and is cleared when that step is
     * retried successfully; a decided set-aside lasts until the child's next
     * execution ends some other way, so a later run of the child does not
     * uncover a report the user chose not to send.
     */
    function setAside(sessionID, decided) {
        state.deferred.add(sessionID);
        if (decided)
            state.decided.add(sessionID);
    }
    /** Shows a child's report to the parent again. */
    function show(sessionID) {
        state.deferred.delete(sessionID);
        state.decided.delete(sessionID);
    }
    /** Stops a reactive failure that is still waiting for fallback coordination. */
    function cancelReaction(sessionID, reason) {
        const gate = reactions.get(sessionID);
        if (!gate)
            return;
        reactions.delete(sessionID);
        gate.cancel(reason);
    }
    /** Re-checks the session's model now instead of waiting for the next poll. */
    function wakeReaction(sessionID) {
        reactions.get(sessionID)?.wake();
    }
    function forgetReaction(sessionID, gate) {
        if (reactions.get(sessionID) === gate)
            reactions.delete(sessionID);
    }
    /**
     * Admits a synthetic message that starts an execution; the `context` hook
     * strips it from the request. Returns whether the message was admitted.
     */
    async function admitTrigger(sessionID) {
        try {
            await session.synthetic({
                sessionID,
                text: TRIGGER_TEXT,
                description: t.triggerDescription,
                metadata: { [MARKER]: { trigger: true } },
            });
            return true;
        }
        catch (error) {
            log(`could not resume session ${sessionID}: ${describe(error)}`);
            return false;
        }
    }
    function fromSignal(signal) {
        if (signal === "model-selected" || signal === "tui-decision")
            return { type: "continue" };
        if (signal === "prompt")
            return { type: "released-by-prompt" };
        return { type: "abandoned" };
    }
    // -----------------------------------------------------------------------
    // The dialog
    // -----------------------------------------------------------------------
    function notifyForm(formID, formState) {
        if (typeof formID !== "string")
            return;
        const waiter = formWaiters.get(formID);
        if (!waiter)
            return;
        formWaiters.delete(formID);
        waiter(formState);
    }
    /**
     * Waits for the form's reply, for a signal addressed to the hold (a prompt,
     * an interruption, a model switch) or for the timeout, whichever is first.
     * A poll of the form's state backs the events up, so a lost event cannot
     * stall the session.
     */
    async function waitForForm(hold) {
        const formID = hold.formID;
        let stopped = false;
        const replied = new Promise((resolve) => {
            formWaiters.set(formID, (formState) => resolve({ kind: "form", state: formState }));
            void (async () => {
                while (!stopped) {
                    await sleep(pollMs);
                    if (stopped)
                        return;
                    try {
                        const detail = await session.form.get({ sessionID: hold.sessionID, formID });
                        if (!stopped && detail.state.status !== "pending") {
                            formWaiters.delete(formID);
                            resolve({ kind: "form", state: detail.state });
                            return;
                        }
                    }
                    catch (error) {
                        log(`could not read the dialog of session ${hold.sessionID}: ${describe(error)}`);
                    }
                }
            })();
        });
        const signalled = hold.signals.arrived().then(() => ({ kind: "signal" }));
        const expired = timeout(config.timeoutMs).then(() => ({ kind: "timeout" }));
        try {
            return await Promise.race([replied, signalled, expired]);
        }
        finally {
            stopped = true;
            formWaiters.delete(formID);
        }
    }
    /** Shows the dialog and returns what the user decided, or why nothing was decided. */
    async function decide(hold) {
        const form = await session.form.create({
            sessionID: hold.sessionID,
            title: t.formTitle,
            metadata: buildFormMetadata(hold, t),
            fields: buildFormFields({ isChild: hold.isChild, model: hold.model }, t),
        });
        hold.formID = form.id;
        hold.phase = "asking";
        const result = await waitForForm(hold);
        if (result.kind === "signal") {
            await cancelForm(hold);
            return fromSignal(await hold.signals.next());
        }
        if (result.kind === "timeout") {
            await cancelForm(hold);
            return { type: "timeout" };
        }
        if (result.state.status !== "answered" && result.state.status !== "cancelled") {
            await cancelForm(hold);
            return { type: "timeout" };
        }
        // Settled: a later release must not try to cancel it again.
        hold.formID = undefined;
        if (result.state.status === "cancelled") {
            // A dismissed dialog keeps the session held until a prompt arrives or the execution ends.
            hold.phase = PHASE_PARKED;
            return await parked(hold);
        }
        const action = parseAnswer(result.state.answer);
        if (action === "continue")
            return { type: "continue" };
        if (action === "continue-model") {
            // The user switches the session's model with OpenCode's own picker; the
            // TUI entry reports back through metadata when the form cannot.
            hold.phase = PHASE_AWAITING_MODEL;
            return fromSignal(await hold.signals.next());
        }
        return { type: "stop" };
    }
    async function parked(hold) {
        for (;;) {
            const signal = await hold.signals.next();
            if (signal === "prompt")
                return { type: "released-by-prompt" };
            if (signal === "abandoned")
                return { type: "abandoned" };
            // A model switch means nothing while no continuation is pending.
        }
    }
    // -----------------------------------------------------------------------
    // Retry hook
    // -----------------------------------------------------------------------
    async function handleRetry(event) {
        if (disposed || !isRecord(event) || typeof event.sessionID !== "string")
            return;
        const sessionID = event.sessionID;
        if (state.holds.has(sessionID))
            return;
        const error = event.error;
        if (!isRecord(error) || isAbort(error))
            return;
        const decision = event.decision;
        const givesUp = isRecord(decision) && decision.retry === false;
        const lastAttempt = !givesUp && event.attempt >= config.lastAttempt && !state.popped.has(sessionID);
        if (!givesUp && !lastAttempt)
            return;
        state.popped.add(sessionID);
        const info = await getSession(sessionID);
        const model = toRef(event.model);
        const hold = createHold(state, {
            sessionID,
            kind: "retry",
            error,
            ...(model ? { model } : {}),
            ...(info ? { session: info } : {}),
            now: deps.now?.(),
        });
        let outcome;
        try {
            outcome = await decide(hold);
        }
        catch (caught) {
            log(`could not ask about session ${sessionID}: ${describe(caught)}`);
            outcome = { type: "error" };
        }
        await settleRetry(hold, outcome, event);
        if (state.holds.get(sessionID) === hold)
            state.holds.delete(sessionID);
    }
    async function settleRetry(hold, outcome, event) {
        switch (outcome.type) {
            case "continue":
                // OpenCode re-runs the same step with the same messages on the session's current model.
                event.decision = { retry: true, delay: 0 };
                return;
            case "stop":
            case "timeout":
                // The normal path: nothing is set aside, and a subagent reports as usual.
                state.released.add(hold.sessionID);
                show(hold.sessionID);
                event.decision = { retry: false };
                return;
            case "released-by-prompt":
                // The failed step is given up; the prompt starts a fresh execution. The
                // subagent's failure report is set aside so the parent is not told of a
                // failure the user is already handling.
                state.released.add(hold.sessionID);
                if (hold.isChild)
                    setAside(hold.sessionID, true);
                else
                    show(hold.sessionID);
                event.decision = { retry: false };
                return;
            case "abandoned":
                return;
            case "error":
                show(hold.sessionID);
                return;
        }
    }
    /**
     * Waits a short coordination window for another plugin (model-fallback) to
     * switch the session off the model its failed step ran on. The event stream
     * has no plugin ordering, so the switch may arrive shortly after the failure
     * event reaches this plugin. Returns `"takeover"` as soon as the session
     * model differs from the failed model, `"cancelled"` when a lifecycle event
     * superseded this failure, or `"timeout"` when the model stayed put (or
     * could not be read) and the usual dialog should be shown.
     */
    async function waitForFallback(sessionID, failedModel, info, gate) {
        const deadline = Date.now() + fallbackWaitMs;
        let latest = info;
        for (;;) {
            if (disposed || gate.cancelled)
                return "cancelled";
            if (failedModel) {
                const current = toRef(latest?.model);
                if (current && !sameRef(current, failedModel))
                    return "takeover";
            }
            const remaining = deadline - Date.now();
            if (remaining <= 0)
                return "timeout";
            const step = await gate.wait(Math.min(fallbackPollMs, remaining));
            if (step === "cancelled" || disposed)
                return "cancelled";
            const fresh = await getSession(sessionID, { quiet: true });
            if (fresh)
                latest = fresh;
        }
    }
    async function onExecutionFailed(sessionID, error) {
        const stepModel = stepModels.get(sessionID);
        stepModels.delete(sessionID);
        state.stripFailedResponse.delete(sessionID);
        if (state.released.has(sessionID)) {
            // The user stopped this session on purpose; its report is already handled.
            state.released.delete(sessionID);
            return;
        }
        // A newer failure of the same session supersedes one still waiting.
        cancelReaction(sessionID, "superseded");
        release(sessionID);
        if (isAbort(error)) {
            show(sessionID);
            return;
        }
        const gate = new ReactionGate();
        reactions.set(sessionID, gate);
        const info = await getSession(sessionID);
        const aborted = gate.reason;
        if (disposed ||
            aborted === "disposed" ||
            aborted === "deleted" ||
            aborted === "superseded" ||
            aborted === "ended") {
            forgetReaction(sessionID, gate);
            return;
        }
        // The report is on its way to the parent now; it stays set aside whatever the user decides, until the child's next execution ends.
        if (info?.parentID)
            setAside(sessionID, true);
        else
            show(sessionID);
        if (info?.time?.archived) {
            show(sessionID);
            forgetReaction(sessionID, gate);
            return;
        }
        if (gate.cancelled) {
            // A new step or execution already took over while the session was read.
            forgetReaction(sessionID, gate);
            return;
        }
        // If the session already switched off the failed step's model,
        // model-fallback (or a manual switch) took over: ask nothing.
        const failedModel = stepModel ?? toRef(info?.model);
        if (failedModel) {
            const current = toRef(info?.model);
            if (current && !sameRef(current, failedModel)) {
                forgetReaction(sessionID, gate);
                return;
            }
        }
        const waited = await waitForFallback(sessionID, failedModel, info, gate);
        if (waited !== "timeout" || gate.cancelled || disposed) {
            forgetReaction(sessionID, gate);
            return;
        }
        forgetReaction(sessionID, gate);
        const model = toRef(info?.model);
        const hold = createHold(state, {
            sessionID,
            kind: "reactive",
            error: isRecord(error) ? error : { type: "unknown", message: "" },
            ...(model ? { model } : {}),
            ...(info ? { session: info } : {}),
            now: deps.now?.(),
        });
        let outcome;
        try {
            outcome = await decide(hold);
        }
        catch (caught) {
            log(`could not ask about session ${sessionID}: ${describe(caught)}`);
            outcome = { type: "error" };
        }
        await settleReactive(hold, outcome);
        // A later failure of the same session may already have opened its own dialog.
        if (state.holds.get(sessionID) === hold)
            state.holds.delete(sessionID);
    }
    async function settleReactive(hold, outcome) {
        switch (outcome.type) {
            case "continue": {
                // The report stays set aside until this execution ends some other way, so
                // the parent does not act on a failure being retried.
                const strip = storesFailedResponse(hold.error);
                if (strip)
                    state.stripFailedResponse.add(hold.sessionID);
                const admitted = await admitTrigger(hold.sessionID);
                if (!admitted && strip)
                    state.stripFailedResponse.delete(hold.sessionID);
                return;
            }
            case "stop":
            case "timeout":
                // The normal path. The report is already in the parent's history: show it
                // again and let the parent run so it reads it.
                show(hold.sessionID);
                if (hold.isChild)
                    await admitTrigger(hold.parentID);
                return;
            case "released-by-prompt":
            case "abandoned":
                // Dismissed, or the user moved on: the report stays set aside until the parent runs for another reason.
                return;
            case "error":
                // Behave as if the plugin were not installed.
                show(hold.sessionID);
                if (hold.isChild)
                    await admitTrigger(hold.parentID);
                return;
        }
    }
    // -----------------------------------------------------------------------
    // Context hook
    // -----------------------------------------------------------------------
    function handleContext(event) {
        if (disposed || !isRecord(event) || !Array.isArray(event.messages))
            return;
        const sessionID = typeof event.sessionID === "string" ? event.sessionID : undefined;
        let strip = false;
        if (sessionID && state.stripFailedResponse.has(sessionID) && event.messages.some(isTrigger)) {
            strip = true;
            state.stripFailedResponse.delete(sessionID);
        }
        const rewritten = applyContext(event.messages, state.deferred, t.placeholder, { stripFailedResponse: strip });
        if (rewritten)
            event.messages = rewritten;
    }
    // -----------------------------------------------------------------------
    // Events
    // -----------------------------------------------------------------------
    async function handleEvent(raw) {
        if (disposed || !isRecord(raw) || typeof raw.type !== "string")
            return;
        const data = isRecord(raw.data) ? raw.data : {};
        const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined;
        if (!(await ownLocation(raw, sessionID)))
            return;
        if (disposed)
            return;
        const hold = sessionID ? state.holds.get(sessionID) : undefined;
        switch (raw.type) {
            case "form.replied":
                notifyForm(data.id, { status: "answered", answer: isRecord(data.answer) ? data.answer : {} });
                return;
            case "form.cancelled":
                notifyForm(data.id, { status: "cancelled" });
                return;
            case "session.execution.started":
                if (!sessionID)
                    return;
                // A new execution starts with a fresh last-attempt allowance. A report
                // set aside stays set aside: it is already in the parent's inbox, and
                // the new execution may be the prompt that released a parked subagent.
                state.popped.delete(sessionID);
                state.released.delete(sessionID);
                stepModels.delete(sessionID);
                cancelReaction(sessionID, "started");
                release(sessionID);
                return;
            case "session.execution.succeeded":
                if (!sessionID)
                    return;
                show(sessionID);
                state.released.delete(sessionID);
                state.stripFailedResponse.delete(sessionID);
                stepModels.delete(sessionID);
                cancelReaction(sessionID, "ended");
                release(sessionID);
                return;
            case "session.execution.interrupted":
                // Stopped by hand (or by a shutdown): OpenCode reports "cancelled" as usual.
                if (sessionID) {
                    show(sessionID);
                    state.released.delete(sessionID);
                    state.stripFailedResponse.delete(sessionID);
                    stepModels.delete(sessionID);
                    cancelReaction(sessionID, "ended");
                    release(sessionID);
                }
                return;
            case "session.execution.failed":
                if (sessionID) {
                    void onExecutionFailed(sessionID, data.error).catch((error) => {
                        log(`failed to handle the failure of session ${sessionID}: ${describe(error)}`);
                    });
                }
                return;
            case "session.step.started":
                if (!sessionID)
                    return;
                {
                    const model = toRef(data.model);
                    if (model)
                        stepModels.set(sessionID, model);
                    else
                        stepModels.delete(sessionID);
                }
                // A new step on this session supersedes any failure still waiting.
                cancelReaction(sessionID, "started");
                return;
            case "session.step.failed":
                // The earliest word that a step is failing for good. Marking here, before
                // the execution settles and the report is delivered, is what lets the
                // parent's next step find the mark. A failure the user chose is already
                // accounted for, and so is a failure under an open dialog; a stop by
                // hand is published the same way and is not a failure to set aside.
                if (sessionID && !hold && !state.released.has(sessionID) && !isAbort(data.error))
                    setAside(sessionID, false);
                return;
            case "session.step.ended":
                // The attempt that failed was retried and succeeded; nothing will be
                // reported, unless the user already decided on an earlier report.
                if (sessionID && data.finish !== "error" && !state.decided.has(sessionID))
                    state.deferred.delete(sessionID);
                return;
            case "session.model.selected":
                if (sessionID)
                    wakeReaction(sessionID);
                if (hold && hold.phase === PHASE_AWAITING_MODEL)
                    hold.signals.push("model-selected");
                return;
            case "session.metadata.updated":
                onMetadata(sessionID, data.metadata);
                return;
            case "session.inbox.enqueued":
                if (sessionID && isRecord(data.item) && data.item.type === "user")
                    cancelReaction(sessionID, "started");
                if (hold && isRecord(data.item) && data.item.type === "user")
                    hold.signals.push("prompt");
                return;
            case "session.deleted":
                if (!sessionID)
                    return;
                cancelReaction(sessionID, "deleted");
                stepModels.delete(sessionID);
                release(sessionID, { cancel: false });
                show(sessionID);
                state.released.delete(sessionID);
                state.stripFailedResponse.delete(sessionID);
                state.popped.delete(sessionID);
                return;
            default:
        }
    }
    /**
     * The TUI entry reports a decision through `session.metadata[MARKER].decision`
     * when the form cannot express it. The key is removed again so it does not
     * linger in the session's metadata.
     */
    function onMetadata(sessionID, metadata) {
        if (!sessionID || !isRecord(metadata))
            return;
        const marker = metadata[MARKER];
        if (!isRecord(marker))
            return;
        const hold = state.holds.get(sessionID);
        if (hold && hold.phase === PHASE_AWAITING_MODEL && typeof marker.decision === "string") {
            hold.signals.push("tui-decision");
        }
        void (async () => {
            const info = await getSession(sessionID);
            if (!info || !isRecord(info.metadata) || !(MARKER in info.metadata))
                return;
            const next = { ...info.metadata };
            delete next[MARKER];
            try {
                await session.update({ sessionID, metadata: next });
            }
            catch (error) {
                log(`could not clean the metadata of session ${sessionID}: ${describe(error)}`);
            }
        })();
    }
    /**
     * The global event stream delivers every location's events to every
     * instance, and some events (`session.execution.failed`) carry no location
     * of their own. Those are attributed through the session they name.
     */
    async function ownLocation(event, sessionID) {
        const directory = event.location?.directory;
        if (!deps.directory)
            return true;
        if (typeof directory === "string") {
            return normalizeDirectory(directory) === normalizeDirectory(deps.directory);
        }
        // Form replies are consumed only by the local dialog waiter and need no lookup.
        if (!sessionID || event.type === "form.replied" || event.type === "form.cancelled")
            return true;
        const info = await getSession(sessionID, { quiet: true });
        const sessionDirectory = info?.location?.directory;
        if (typeof sessionDirectory === "string") {
            return normalizeDirectory(sessionDirectory) === normalizeDirectory(deps.directory);
        }
        // Sessions without a location (e.g. test fixtures or older data) stay
        // permissive. A deleted session cannot be looked up and its cleanup has no
        // cross-location side effects; a failed execution whose session is unknown
        // must not open a dialog.
        if (!info && event.type === "session.execution.failed")
            return false;
        return true;
    }
    // -----------------------------------------------------------------------
    return {
        state,
        handleRetry,
        handleContext,
        handleEvent,
        replyForm: notifyForm,
        pending: () => [...state.holds.keys()],
        async dispose() {
            disposed = true;
            for (const sessionID of [...reactions.keys()])
                cancelReaction(sessionID, "disposed");
            reactions.clear();
            stepModels.clear();
            for (const timer of timers)
                clearTimeout(timer);
            timers.clear();
            for (const hold of state.holds.values()) {
                hold.signals.push("abandoned");
                await cancelForm(hold);
            }
            state.holds.clear();
            state.deferred.clear();
            state.decided.clear();
            state.released.clear();
            state.stripFailedResponse.clear();
            state.popped.clear();
            formWaiters.clear();
        },
    };
}
/** `aborted` is a cancellation, not a failure to ask about. */
function isAbort(error) {
    return isRecord(error) && error.type === "aborted";
}
/**
 * Failures whose step leaves its partial or empty assistant message in the
 * session history. A continued step must not send that message back to the model.
 */
function storesFailedResponse(error) {
    return isRecord(error) && (error.type === "output-limit" || error.type === "empty-response");
}
/**
 * Compares directories the way the platform does: Windows paths are
 * case-insensitive, accept either separator and may carry the extended-length
 * prefix; trailing separators do not matter anywhere.
 */
function normalizeDirectory(directory) {
    let value = directory.replace(/\\/g, "/");
    if (value.startsWith("//?/"))
        value = value.slice(4);
    value = value.replace(/\/+/g, "/");
    while (value.length > 1 && value.endsWith("/"))
        value = value.slice(0, -1);
    return process.platform === "win32" ? value.toLowerCase() : value;
}
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function describe(error) {
    if (error instanceof Error)
        return error.message;
    return String(error);
}
/**
 * Cancellation/wake gate of one reactive failure that is waiting out the
 * model-fallback coordination window. `wait` resolves for a wake-up (model
 * selected), a cancellation (lifecycle event, deletion, dispose) or timeout.
 */
class ReactionGate {
    cancelled = false;
    reason;
    listeners = new Set();
    cancel(reason) {
        if (this.cancelled)
            return;
        this.cancelled = true;
        this.reason = reason;
        this.signal();
    }
    wake() {
        if (!this.cancelled)
            this.signal();
    }
    wait(ms) {
        if (this.cancelled)
            return Promise.resolve("cancelled");
        if (ms <= 0)
            return Promise.resolve("timeout");
        return new Promise((resolve) => {
            let timer;
            let settled = false;
            const finish = (result) => {
                if (settled)
                    return;
                settled = true;
                if (timer !== undefined)
                    clearTimeout(timer);
                this.listeners.delete(onSignal);
                resolve(result);
            };
            const onSignal = () => finish(this.cancelled ? "cancelled" : "wake");
            this.listeners.add(onSignal);
            timer = setTimeout(() => finish("timeout"), ms);
        });
    }
    signal() {
        for (const listener of [...this.listeners])
            listener();
    }
}
