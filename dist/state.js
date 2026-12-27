/**
 * Plugin state: one hold per session being asked about, plus the bookkeeping
 * that ties hook calls and events together across a session's executions.
 */
import { PHASE_ASKING } from "./shared.js";
export function createState() {
    return {
        holds: new Map(),
        deferred: new Set(),
        decided: new Set(),
        released: new Set(),
        stripFailedResponse: new Set(),
        popped: new Set(),
    };
}
export function createHold(state, input) {
    const parentID = input.session?.parentID;
    const hold = {
        sessionID: input.sessionID,
        kind: input.kind,
        error: input.error,
        ...(input.model ? { model: input.model } : {}),
        ...(parentID ? { parentID } : {}),
        isChild: Boolean(parentID),
        ...(input.session?.title ? { title: input.session.title } : {}),
        ...(input.session?.agent ? { agent: input.session.agent } : {}),
        createdAt: input.now ?? Date.now(),
        phase: PHASE_ASKING,
        signals: new SignalBox(),
    };
    state.holds.set(input.sessionID, hold);
    return hold;
}
/**
 * A one-consumer queue of signals with a second, non-consuming view that
 * tells when at least one signal is waiting. The dialog wait races on the
 * second view while a form reply is pending, then drains the queue.
 */
export class SignalBox {
    queue = [];
    waiter;
    tick = pendingTick();
    push(signal) {
        const waiter = this.waiter;
        if (waiter) {
            this.waiter = undefined;
            waiter(signal);
            return;
        }
        this.queue.push(signal);
        this.tick.resolve();
    }
    /** Resolves once a signal is waiting; stays pending otherwise. */
    arrived() {
        return this.tick.promise;
    }
    /** The next signal, buffered or not yet sent. */
    next() {
        const first = this.queue.shift();
        if (first !== undefined) {
            if (this.queue.length === 0)
                this.tick = pendingTick();
            return Promise.resolve(first);
        }
        return new Promise((resolve) => {
            this.waiter = resolve;
        });
    }
}
function pendingTick() {
    let resolve;
    const promise = new Promise((done) => {
        resolve = done;
    });
    return { promise, resolve };
}
