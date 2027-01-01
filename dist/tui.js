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
import { CLAIM_TTL_MS } from "./constants.js";
import { resolveConfig } from "./config.js";
import { formatModelRef, sameRef, toRef } from "./model.js";
import { ACTION_CONTINUE_MODEL, DECISION_CONTINUE, FIELD_ACTION, MARKER, MODEL_FALLBACK_KEY, PLUGIN_ID } from "./shared.js";
import { strings } from "./strings.js";
export default {
    id: PLUGIN_ID,
    async setup(ctx) {
        const { config } = resolveConfig(ctx.options);
        if (!config.enabled)
            return;
        const t = strings(config.language);
        // Settlement events carry no metadata. Remember observed creations, and
        // also recognise forms synced into the store before this TUI saw them.
        const forms = new Map();
        const pickers = new Set();
        function takeForm(id, sessionID) {
            const remembered = forms.get(id);
            forms.delete(id);
            if (remembered)
                return remembered;
            if (typeof sessionID !== "string" || sessionID === "global")
                return;
            const form = ctx.data.session.form?.list?.(sessionID)?.find((item) => item.id === id);
            if (isRecord(form?.metadata?.[MARKER]))
                return sessionID;
        }
        /** Closes every picker of this TUI instance for `sessionID` without deciding anything. */
        function closePickers(sessionID) {
            let open = false;
            for (const picker of [...pickers]) {
                if (picker.sessionID !== sessionID || picker.autoClosed)
                    continue;
                picker.autoClosed = true;
                if (picker.open)
                    open = true;
            }
            // Only an already shown picker has a dialog to close; one still preparing
            // notices the flag before it opens anything.
            if (open)
                ctx.ui.dialog.clear();
        }
        const closeFor = (event) => {
            const sessionID = event?.data?.sessionID;
            if (typeof sessionID === "string")
                closePickers(sessionID);
        };
        const offs = [
            ctx.data.on("form.created", (event) => {
                const form = event.data.form;
                if (!isRecord(form?.metadata?.[MARKER]) || typeof form.sessionID !== "string")
                    return;
                forms.set(form.id, form.sessionID);
                if (form.sessionID !== "global")
                    refreshForm(ctx, form.sessionID);
            }),
            ctx.data.on("form.replied", (event) => {
                const { id, answer } = event.data;
                const sessionID = takeForm(id, event.data.sessionID);
                if (!sessionID)
                    return;
                if (sessionID !== "global")
                    refreshForm(ctx, sessionID);
                if (!isRecord(answer) || answer[FIELD_ACTION] !== ACTION_CONTINUE_MODEL)
                    return;
                void pickModel(ctx, sessionID, t, config.includeVariants, pickers);
            }),
            ctx.data.on("form.cancelled", (event) => {
                const sessionID = takeForm(event.data.id, event.data.sessionID);
                if (sessionID && sessionID !== "global")
                    refreshForm(ctx, sessionID);
            }),
            // The held session is retrying, finished, stopped, deleted, or its model
            // changed: a picker waiting for that session is no longer needed.
            ctx.data.on("session.execution.started", closeFor),
            ctx.data.on("session.execution.succeeded", closeFor),
            ctx.data.on("session.execution.failed", closeFor),
            ctx.data.on("session.execution.interrupted", closeFor),
            ctx.data.on("session.step.started", closeFor),
            ctx.data.on("session.retry.scheduled", closeFor),
            ctx.data.on("session.deleted", closeFor),
            ctx.data.on("session.model.selected", closeFor),
            ctx.data.on("session.inbox.enqueued", (event) => {
                const item = event.data.item;
                if (isRecord(item) && item.type === "user")
                    closeFor(event);
            }),
            ctx.data.on("session.metadata.updated", (event) => {
                const sessionID = event.data.sessionID;
                if (typeof sessionID !== "string")
                    return;
                const metadata = event.data.metadata;
                if (!isRecord(metadata))
                    return;
                const marker = metadata[MARKER];
                if (isRecord(marker) && typeof marker.decision === "string") {
                    // Another window handled its picker.
                    closePickers(sessionID);
                    return;
                }
                if (switchingClaim(metadata))
                    closePickers(sessionID);
            }),
        ];
        return () => {
            for (const picker of pickers)
                picker.autoClosed = true;
            if ([...pickers].some((picker) => picker.open))
                ctx.ui.dialog.clear();
            pickers.clear();
            for (const off of offs)
                off();
        };
    },
};
/**
 * A form created by the server entry is published without a location, and the
 * TUI store ignores location-less `form.created` events. Syncing the session's
 * pending forms both shows new dialogs and removes settled ones on TUI versions
 * that also ignore location-less reply/cancel events. The host's sync cache
 * queues an invalidated refresh behind an in-flight one, so its older snapshot
 * cannot overwrite the final refresh.
 * Non-global session forms are keyed by session ID alone; location only scopes
 * global forms, which the server entry does not create and callers skip here.
 */
function refreshForm(ctx, sessionID) {
    const form = ctx.data?.session?.form;
    if (!form || typeof form.invalidate !== "function" || typeof form.sync !== "function")
        return;
    try {
        form.invalidate(sessionID);
        void Promise.resolve(form.sync(sessionID)).catch(() => { });
    }
    catch {
        // Reopening or reloading the session reconciles its forms if this fails.
    }
}
/** Opens OpenCode's select dialog over the available models and switches the held session to the one picked. */
async function pickModel(ctx, sessionID, t, includeVariants, pickers) {
    const picker = { sessionID, open: false, autoClosed: false };
    pickers.add(picker);
    try {
        const location = ctx.location;
        try {
            await ctx.data.location.model.sync(location);
            await ctx.data.location.provider.sync(location);
        }
        catch {
            // The collections may already be populated; an empty list is shown otherwise.
        }
        // The session moved on while the model list was loading.
        if (picker.autoClosed)
            return;
        const session = ctx.data.session.get(sessionID);
        const current = toRef(session?.model);
        const providers = new Map((ctx.data.location.provider.list(location) ?? []).map((provider) => [provider.id, provider.name]));
        const refs = new Map();
        const options = (ctx.data.location.model.list(location) ?? [])
            .filter((model) => model.enabled)
            .flatMap((model) => entries(model, includeVariants))
            // The model that failed is the "continue with the original model" choice.
            .filter((entry) => !sameRef(entry.ref, current))
            .map((entry) => {
            const key = formatModelRef(entry.ref);
            refs.set(key, entry.ref);
            return {
                title: entry.variant ? `${entry.name} — ${entry.variant}` : entry.name,
                value: key,
                description: formatModelRef({ providerID: entry.ref.providerID, id: entry.ref.id }),
                category: providers.get(entry.ref.providerID) ?? entry.ref.providerID,
            };
        })
            .sort((a, b) => a.category.localeCompare(b.category) || a.title.localeCompare(b.title));
        picker.open = true;
        const picked = await ctx.ui.dialog.select({
            title: t.pickerTitle,
            placeholder: t.pickerPlaceholder,
            options,
            ...(current ? { current: formatModelRef(current) } : {}),
            search: (query, list) => {
                const needle = query.trim().toLowerCase();
                if (!needle)
                    return list;
                return list.filter((option) => `${option.category ?? ""} ${option.title} ${option.description}`.toLowerCase().includes(needle));
            },
        });
        pickers.delete(picker);
        if (picked === undefined) {
            // Closed because another window handled it or the session moved on: do nothing.
            if (picker.autoClosed)
                return;
            // Dismissed: continue on the model the session already uses.
            ctx.ui.toast.show({ message: t.pickerCancelled, variant: "info", sessionID });
            await signal(ctx, sessionID);
            return;
        }
        const ref = refs.get(picked);
        if (!ref)
            return;
        try {
            await ctx.client.session.switchModel({ sessionID, model: ref });
        }
        catch (error) {
            ctx.ui.toast.show({ message: `Failed to switch model: ${describe(error)}`, variant: "error", sessionID });
            return;
        }
        ctx.ui.toast.show({ message: t.pickerSwitched(formatModelRef(ref)), variant: "success", sessionID });
        // `session.model.selected` normally unblocks the server entry; the signal
        // covers a picker that switched to the model already selected.
        await signal(ctx, sessionID);
    }
    catch (error) {
        ctx.ui.toast.show({ message: describe(error), variant: "error", sessionID });
    }
    finally {
        pickers.delete(picker);
    }
}
/** Whether `metadata` carries a fresh `switching` claim from model-fallback. */
function switchingClaim(metadata) {
    const fallback = metadata[MODEL_FALLBACK_KEY];
    if (!isRecord(fallback))
        return false;
    const claim = fallback.claim;
    if (!isRecord(claim) || claim.state !== "switching")
        return false;
    return typeof claim.at === "number" && Number.isFinite(claim.at) && Date.now() - claim.at <= CLAIM_TTL_MS;
}
function entries(model, includeVariants) {
    const base = { providerID: model.providerID, id: model.id };
    const name = model.name?.trim() || formatModelRef(base);
    const variants = includeVariants
        ? (model.variants ?? [])
            .map((variant) => (isRecord(variant) ? variant.id : variant))
            .filter((variant) => typeof variant === "string" && variant.length > 0 && variant !== "default")
        : [];
    // The model as such is its default variant; named variants follow it.
    return [{ ref: base, name }, ...variants.map((variant) => ({ ref: { ...base, variant }, name, variant }))];
}
/** Reports a decision the form cannot express through the session's metadata; the server entry removes the key. */
async function signal(ctx, sessionID) {
    const session = ctx.data.session.get(sessionID);
    const metadata = { ...(isRecord(session?.metadata) ? session.metadata : {}), [MARKER]: { decision: DECISION_CONTINUE } };
    await ctx.client.session.update({ sessionID, metadata });
}
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function describe(error) {
    if (error instanceof Error)
        return error.message;
    return String(error);
}
