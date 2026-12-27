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
 * The module imports nothing at runtime besides its own files: the TUI loads
 * it in-process and only requires a `{ id, setup }` default export.
 */
import { resolveConfig } from "./config.js";
import { formatModelRef, sameRef, toRef } from "./model.js";
import { ACTION_CONTINUE_MODEL, DECISION_CONTINUE, FIELD_ACTION, MARKER, PLUGIN_ID } from "./shared.js";
import { strings } from "./strings.js";
export default {
    id: PLUGIN_ID,
    async setup(ctx) {
        const { config } = resolveConfig(ctx.options);
        if (!config.enabled)
            return;
        const t = strings(config.language);
        // `form.replied` carries no metadata, so the plugin's forms are recognised
        // when they are created and remembered by id until they are replied to.
        const forms = new Map();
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
                const sessionID = forms.get(id);
                forms.delete(id);
                if (!sessionID || !isRecord(answer) || answer[FIELD_ACTION] !== ACTION_CONTINUE_MODEL)
                    return;
                void pickModel(ctx, sessionID, t, config.includeVariants);
            }),
            ctx.data.on("form.cancelled", (event) => forms.delete(event.data.id)),
        ];
        return () => {
            for (const off of offs)
                off();
        };
    },
};
/**
 * A form created by the server entry is published without a location, and the
 * TUI store ignores location-less `form.created` events. Syncing the session's
 * forms from the API puts the dialog into the store, so it shows up while the
 * session is already open instead of waiting for the session to be reopened.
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
        // The dialog still appears when the session is opened or reloaded.
    }
}
/** Opens OpenCode's select dialog over the available models and switches the held session to the one picked. */
async function pickModel(ctx, sessionID, t, includeVariants) {
    try {
        const location = ctx.location;
        try {
            await ctx.data.location.model.sync(location);
            await ctx.data.location.provider.sync(location);
        }
        catch {
            // The collections may already be populated; an empty list is shown otherwise.
        }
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
        if (picked === undefined) {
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
