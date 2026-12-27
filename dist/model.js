/** Model reference helpers shared by the server and TUI entries. */
export function toRef(value) {
    if (!isRecord(value))
        return undefined;
    if (typeof value.providerID !== "string" || typeof value.id !== "string")
        return undefined;
    const variant = typeof value.variant === "string" && value.variant.length > 0 ? value.variant : undefined;
    return { providerID: value.providerID, id: value.id, ...(variant ? { variant } : {}) };
}
/** An unset variant and the explicit "default" variant are the same selection, matching OpenCode. */
export function sameRef(a, b) {
    if (!a || !b)
        return a === b;
    return a.providerID === b.providerID && a.id === b.id && variantOf(a) === variantOf(b);
}
/** `provider/model` or `provider/model#variant`. */
export function formatModelRef(ref) {
    if (!ref)
        return "";
    const variant = variantOf(ref);
    return `${ref.providerID}/${ref.id}${variant ? `#${variant}` : ""}`;
}
function variantOf(ref) {
    const variant = ref.variant?.trim();
    return !variant || variant === "default" ? "" : variant;
}
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
