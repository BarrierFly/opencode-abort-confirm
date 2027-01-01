/**
 * The server-side logic, written against a small `Deps` surface so it can be
 * driven by a fake OpenCode context in tests.
 *
 * Two entry points ask the user:
 *
 * 1. The session `retry` hook. It runs inside the failing step before the
 *    execution ends. Holding there keeps the session busy, so a subagent
 *    reports nothing to its parent until the user decides. The hook asks
 *    only when OpenCode gives up (`decision.retry === false`), never while
 *    OpenCode or an earlier plugin still schedules a retry.
 * 2. `session.execution.failed`, for failures that never reach the hook
 *    (output-limit and empty-response exhaustion, compaction failures,
 *    certificate errors, a spent retry budget). The execution has ended by
 *    then; "continue" starts a new execution that reproduces the failed
 *    request, and a subagent's report is set aside in the parent's context.
 *    A provider failure is first handed to model-fallback through the claim it
 *    publishes in the session metadata. The claim is the only evidence of a
 *    takeover: the session's model having changed is not one, since a manual
 *    switch or a global fallback of another session moves models without
 *    waking this session. So a hidden wait ends in a new execution (nothing
 *    more to ask), or in the dialog when the claim is declined or expires.
 *
 * Event handling never awaits a dialog: the event loop must keep serving
 * other sessions while one dialog is open. It does await session reads, and
 * the session can move on meanwhile; every write that follows such an await
 * is checked against the session's lifecycle first, so a late handler never
 * reinstates a set-aside that a newer execution has already ended.
 */
import { CLAIM_TTL_MS, FORM_POLL_MS } from "./constants.js";
import { buildFormFields, buildFormMetadata, parseAnswer } from "./form.js";
import { toRef } from "./model.js";
import { applyContext, isTrigger } from "./report.js";
import { MARKER, MODEL_FALLBACK_KEY, PHASE_ASKING, PHASE_AWAITING_MODEL, PHASE_PARKED, TRIGGER_TEXT } from "./shared.js";
import { createHold, createState } from "./state.js";
export function createController(deps) {
    const { config, strings: t, session } = deps;
    const log = deps.log;
    const pollMs = deps.pollMs ?? FORM_POLL_MS;
    const now = () => deps.now?.() ?? Date.now();
    const state = createState();
    const formWaiters = new Map();
    const timers = new Set();
    /**
     * Per session, how many times it moved on (a new failure, execution, step,
     * scheduled retry or user prompt, or an execution that ended some other way
     * than failing) and how many executions ended that way. Both are read around
     * awaits: a handler that was suspended while the session moved on must not
     * write bookkeeping that is already out of date.
     */
    const lifecycle = new Map();
    /** Reactive failures waiting for model-fallback's claim to resolve. */
    const reactions = new Map();
    /** Retry hooks still reading their session before a dialog can be created. */
    const pendingRetries = new Map();
    /** The fresh `switching` claim that closed each hold's dialog, when one did. */
    const closedByClaim = new WeakMap();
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
    /** Stops a retry hook that is still reading its session from opening a dialog. */
    function cancelPendingRetry(sessionID) {
        const pending = pendingRetries.get(sessionID);
        if (!pending)
            return;
        pending.cancelled = true;
        pendingRetries.delete(sessionID);
    }
    /**
     * Unblocks a hold whose execution ended or moved on: nothing it decides from
     * here on matters, so its dialog is closed and the waiting code returns. A
     * deleted session has nothing left to close, so the dialog is forgotten instead.
     */
    function release(sessionID, options) {
        cancelPendingRetry(sessionID);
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
    /** Counts an event after which earlier failure bookkeeping is out of date. */
    function moved(sessionID, ended = false) {
        const counts = lifecycle.get(sessionID) ?? { moved: 0, ended: 0 };
        counts.moved += 1;
        if (ended)
            counts.ended += 1;
        lifecycle.set(sessionID, counts);
    }
    /** A copy of the counters as they stand; the live record changes in place. */
    function snapshot(sessionID) {
        return { ...(lifecycle.get(sessionID) ?? { moved: 0, ended: 0 }) };
    }
    /** Whether an execution of the session ended some other way than failing since `seen`. */
    function endedSince(sessionID, seen) {
        return (lifecycle.get(sessionID)?.ended ?? 0) !== seen.ended;
    }
    /** Stops a reactive failure that is still waiting for the fallback claim. */
    function cancelReaction(sessionID, reason) {
        const reaction = reactions.get(sessionID);
        if (!reaction)
            return;
        reactions.delete(sessionID);
        reaction.gate.cancel(reason);
    }
    function forgetReaction(sessionID, gate) {
        if (reactions.get(sessionID)?.gate === gate)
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
        if (!isRecord(decision) || decision.retry !== false)
            return;
        const pending = { cancelled: false };
        pendingRetries.set(sessionID, pending);
        let info;
        try {
            info = await getSession(sessionID);
        }
        finally {
            if (pendingRetries.get(sessionID) === pending)
                pendingRetries.delete(sessionID);
        }
        // The session moved on while it was being read; leave OpenCode's decision alone.
        if (pending.cancelled || disposed || state.holds.has(sessionID))
            return;
        const model = toRef(event.model);
        const hold = createHold(state, {
            sessionID,
            kind: "retry",
            error,
            ...(model ? { model } : {}),
            ...(info ? { session: info } : {}),
            now: now(),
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
    // -----------------------------------------------------------------------
    // Reactive path: the execution already failed
    // -----------------------------------------------------------------------
    /**
     * A claim is fresh while `now - at <= CLAIM_TTL_MS`; an older claim is
     * treated as absent. Claims and this plugin's own metadata marker are
     * written read-modify-write without a transaction, so a concurrent write to
     * a different key can drop one of them; the worst case is that the claim
     * reads as missing and the dialog opens as usual.
     */
    function freshClaim(metadata) {
        const claim = readClaim(metadata);
        if (!claim)
            return undefined;
        return now() - claim.at <= CLAIM_TTL_MS ? claim : undefined;
    }
    /**
     * Waits for a fresh `switching` claim to resolve, without polling: the gate
     * wakes on `session.metadata.updated` (a fresh `declined` claim asks, a
     * refreshed `switching` claim extends the deadline), on lifecycle
     * cancellations, and once the claim's TTL runs out (treated as no claim, so
     * the dialog opens). A model switch does not end the wait: it is the
     * fallback's switch landing, not proof that the session was resumed.
     */
    async function waitForClaim(sessionID, reaction) {
        for (;;) {
            if (disposed || reaction.gate.cancelled)
                return "cancelled";
            if (reaction.declined)
                return "ask";
            const claim = reaction.claim;
            if (!claim)
                return "ask";
            const remaining = claim.at + CLAIM_TTL_MS - now();
            if (remaining <= 0)
                return "ask";
            const step = await reaction.gate.wait(remaining);
            if (step === "cancelled" || disposed)
                return "cancelled";
        }
    }
    /**
     * Hands a provider failure to model-fallback and returns once this plugin
     * should ask, with the session as it was last read (which may be nothing,
     * when the session could not be read). Returns undefined when nothing is to
     * be asked: the session moved on while waiting (its new execution, step,
     * scheduled retry or prompt, or an execution that ended some other way), it
     * was deleted, or the plugin was disposed.
     *
     * `claim` is the claim that just closed a dialog, when one did; otherwise
     * the claim is read from the session snapshot, with one re-read in case it
     * landed just after the snapshot was taken.
     */
    async function handToFallback(sessionID, info, claim) {
        const gate = new ReactionGate();
        const reaction = { gate, declined: false };
        reactions.set(sessionID, reaction);
        try {
            let current = claim ?? freshClaim(info?.metadata);
            if (current?.state !== "switching") {
                const recheck = await getSession(sessionID, { quiet: true });
                if (disposed || gate.cancelled)
                    return undefined;
                if (recheck)
                    info = recheck;
                current = freshClaim(info?.metadata);
            }
            if (current?.state !== "switching")
                return { info };
            reaction.claim = current;
            const waited = await waitForClaim(sessionID, reaction);
            if (waited === "cancelled" || gate.cancelled || disposed)
                return undefined;
            return { info };
        }
        finally {
            forgetReaction(sessionID, gate);
        }
    }
    async function onExecutionFailed(sessionID, error) {
        // This failure supersedes whatever an earlier handler of the session still
        // has in flight, so it counts as the session moving on for that handler.
        moved(sessionID);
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
        const seen = snapshot(sessionID);
        const gate = new ReactionGate();
        const reaction = { gate, declined: false };
        reactions.set(sessionID, reaction);
        let info = await getSession(sessionID);
        const aborted = gate.reason;
        if (disposed ||
            aborted === "disposed" ||
            aborted === "deleted" ||
            aborted === "superseded" ||
            aborted === "ended") {
            forgetReaction(sessionID, gate);
            return;
        }
        // A newer execution of this session already ended while it was being read,
        // for example a fallback resume that succeeded. Its own report stands; the
        // failure report must not be set aside again behind it, with no event left
        // to uncover either.
        if (endedSince(sessionID, seen)) {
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
            // A new execution is running since the session was read; it keeps the
            // set-aside and settles it when it ends.
            forgetReaction(sessionID, gate);
            return;
        }
        forgetReaction(sessionID, gate);
        let claim;
        for (;;) {
            // Only provider failures are in model-fallback's reactive domain; every
            // other failure goes straight to the dialog.
            if (isProviderFailure(error)) {
                const settled = await handToFallback(sessionID, info, claim);
                if (!settled)
                    return;
                info = settled.info;
            }
            const model = toRef(info?.model);
            const hold = createHold(state, {
                sessionID,
                kind: "reactive",
                error: isRecord(error) ? error : { type: "unknown", message: "" },
                ...(model ? { model } : {}),
                ...(info ? { session: info } : {}),
                now: now(),
            });
            const before = lifecycle.get(sessionID)?.moved ?? 0;
            let outcome;
            try {
                outcome = await decide(hold);
            }
            catch (caught) {
                log(`could not ask about session ${sessionID}: ${describe(caught)}`);
                outcome = { type: "error" };
            }
            // A fresh switching claim closed the dialog so the user cannot answer
            // while a fallback lands. That is not a takeover yet: unless the session
            // moved on meanwhile, the claim is watched, and the dialog opens again
            // if no new execution starts before it expires.
            const closing = closedByClaim.get(hold);
            if (outcome.type === "abandoned" && closing) {
                if (state.holds.get(sessionID) === hold)
                    state.holds.delete(sessionID);
                if ((lifecycle.get(sessionID)?.moved ?? 0) !== before)
                    return;
                claim = closing;
                continue;
            }
            await settleReactive(hold, outcome);
            // A later failure of the same session may already have opened its own dialog.
            if (state.holds.get(sessionID) === hold)
                state.holds.delete(sessionID);
            return;
        }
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
                // A report set aside stays set aside: it is already in the parent's
                // inbox, and the new execution may be the prompt that released a parked subagent.
                state.released.delete(sessionID);
                moved(sessionID);
                cancelReaction(sessionID, "started");
                release(sessionID);
                return;
            case "session.execution.succeeded":
                if (!sessionID)
                    return;
                show(sessionID);
                state.released.delete(sessionID);
                state.stripFailedResponse.delete(sessionID);
                moved(sessionID, true);
                cancelReaction(sessionID, "ended");
                release(sessionID);
                return;
            case "session.execution.interrupted":
                // Stopped by hand (or by a shutdown): OpenCode reports "cancelled" as usual.
                if (sessionID) {
                    show(sessionID);
                    state.released.delete(sessionID);
                    state.stripFailedResponse.delete(sessionID);
                    moved(sessionID, true);
                    cancelReaction(sessionID, "ended");
                    release(sessionID);
                }
                return;
            case "session.retry.scheduled":
                // OpenCode scheduled a retry for this session; any dialog about the
                // failed step is no longer needed and decides nothing new.
                if (sessionID) {
                    moved(sessionID);
                    cancelReaction(sessionID, "started");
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
                // A new step on this session supersedes any failure still waiting and
                // means a dialog about an earlier failure is no longer needed.
                moved(sessionID);
                cancelReaction(sessionID, "started");
                release(sessionID);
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
                // A model switch alone is not a takeover: it neither ends a hidden wait
                // nor closes a dialog, since a manual switch, or a global fallback of
                // another session, moves the model without waking this session. Only
                // a new execution proves a resume; a claim's expiry bounds the wait
                // otherwise, and a dialog stays until the session moves on or is answered.
                if (hold && hold.phase === PHASE_AWAITING_MODEL)
                    hold.signals.push("model-selected");
                return;
            case "session.metadata.updated":
                onMetadata(sessionID, data.metadata);
                return;
            case "session.inbox.enqueued":
                if (sessionID && isRecord(data.item) && data.item.type === "user") {
                    moved(sessionID);
                    cancelReaction(sessionID, "started");
                    cancelPendingRetry(sessionID);
                }
                if (hold && isRecord(data.item) && data.item.type === "user")
                    hold.signals.push("prompt");
                return;
            case "session.deleted":
                if (!sessionID)
                    return;
                cancelReaction(sessionID, "deleted");
                lifecycle.delete(sessionID);
                release(sessionID, { cancel: false });
                show(sessionID);
                state.released.delete(sessionID);
                state.stripFailedResponse.delete(sessionID);
                return;
            default:
        }
    }
    /**
     * Applies the claim model-fallback publishes under
     * `session.metadata["model-fallback"]`. A fresh `switching` claim extends a
     * hidden wait and silently closes an open dialog so the user cannot answer
     * while the switch lands (a reactive handler then watches the claim, see
     * `onExecutionFailed`); a fresh `declined` claim lets a hidden wait ask.
     * Claims are read from the event's metadata only; any other shape is ignored.
     */
    function onClaimMetadata(sessionID, metadata) {
        const claim = freshClaim(metadata);
        if (!claim)
            return;
        if (claim.state === "switching") {
            const reaction = reactions.get(sessionID);
            if (reaction) {
                reaction.claim = claim;
                reaction.gate.wake();
            }
            const hold = state.holds.get(sessionID);
            if (hold && (hold.phase === PHASE_ASKING || hold.phase === PHASE_AWAITING_MODEL)) {
                closedByClaim.set(hold, claim);
                release(sessionID);
            }
            return;
        }
        const reaction = reactions.get(sessionID);
        if (reaction) {
            reaction.declined = true;
            reaction.gate.wake();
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
        onClaimMetadata(sessionID, metadata);
        const marker = metadata[MARKER];
        if (!isRecord(marker))
            return;
        const hold = state.holds.get(sessionID);
        const awaitingModel = hold?.phase === PHASE_AWAITING_MODEL;
        if (awaitingModel && typeof marker.decision === "string") {
            hold.signals.push("tui-decision");
        }
        // Only a decision handoff or a hold waiting for a model switch can leave a
        // marker worth removing; any other metadata update is just observed.
        if (typeof marker.decision !== "string" && !awaitingModel)
            return;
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
            for (const pending of pendingRetries.values())
                pending.cancelled = true;
            pendingRetries.clear();
            lifecycle.clear();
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
            formWaiters.clear();
        },
    };
}
/** `aborted` is a cancellation, not a failure to ask about. */
function isAbort(error) {
    return isRecord(error) && error.type === "aborted";
}
/** Only provider failures are in model-fallback's reactive coordination domain. */
function isProviderFailure(error) {
    return isRecord(error) && typeof error.type === "string" && error.type.startsWith("provider.");
}
/** Reads `metadata["model-fallback"].claim`; anything else is ignored. */
function readClaim(metadata) {
    if (!isRecord(metadata))
        return undefined;
    const fallback = metadata[MODEL_FALLBACK_KEY];
    if (!isRecord(fallback))
        return undefined;
    const claim = fallback.claim;
    if (!isRecord(claim))
        return undefined;
    if (claim.state !== "switching" && claim.state !== "declined")
        return undefined;
    if (typeof claim.at !== "number" || !Number.isFinite(claim.at))
        return undefined;
    return { state: claim.state, at: claim.at };
}
/**
 * Failures whose step leaves its partial or empty assistant message in the
 * session history. A continued step must not send that message back to the model.
 */
function storesFailedResponse(error) {
    return isRecord(error) && (error.type === "output-limit" || error.type === "empty-response");
}
/**
 * Compares directories the way the platform does: Windows paths (drive-letter
 * or UNC) and all paths on Windows are compared case-insensitively, with
 * backslashes folded to slashes and trailing separators removed. Kept in step
 * with model-fallback's normalizer: a drive root such as `C:` and `C:\` both
 * canonicalize to `C:/`, and UNC paths keep their `//host/share` form.
 */
export function normalizeDirectory(directory) {
    let normalized = directory.trim().replace(/\\/g, "/");
    const unc = normalized.startsWith("//");
    normalized = normalized.replace(/\/{2,}/g, "/");
    if (unc)
        normalized = `/${normalized}`;
    if (/^[a-zA-Z]:(?:\/+)?$/.test(normalized)) {
        normalized = `${normalized.slice(0, 2)}/`;
    }
    else {
        while (normalized.length > 1 && normalized.endsWith("/"))
            normalized = normalized.slice(0, -1);
    }
    const windowsPath = process.platform === "win32" || /^[a-zA-Z]:/.test(normalized) || normalized.startsWith("//");
    return windowsPath ? normalized.toLowerCase() : normalized;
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
 * Cancellation/wake gate of one reactive failure that is waiting for
 * model-fallback's claim. `wait` resolves for a wake-up (a claim event), a
 * cancellation (lifecycle event, deletion, dispose) or timeout.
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
