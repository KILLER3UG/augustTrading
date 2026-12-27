/**
 * Sends a request to the chat from another page. First the chat page opens, then the text follows, because only then
 * someone listens.
 */
/** Puts a text into the composer without sending it. */
export const askDeskDraft = (text: string): void => {
    window.dispatchEvent(new CustomEvent('august:goto-workspace'));
    window.setTimeout(() => {
        window.dispatchEvent(new CustomEvent('august:composer-inject', { detail: { text, focus: true } }));
    }, 400);
};

/** Open Settings on one section (App owns the modal and the section). */
export const openSettingsSection = (section: string): void => {
    window.dispatchEvent(new CustomEvent('august:open-settings', { detail: { section } }));
};

export const askDesk = (kind: 'stats' | 'correct' | 'settle' | 'strategy' | 'setting', detail?: unknown): void => {
    window.dispatchEvent(new CustomEvent('august:goto-workspace'));
    window.setTimeout(() => {
        window.dispatchEvent(new CustomEvent(`august:desk-${kind}`, { detail }));
    }, 400);
};
