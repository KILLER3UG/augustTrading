/**
 * desktopFileStore - the slice of `window.electronAPI.store` the file-backed
 * stores use, plus the path-segment hash they share.
 *
 * On desktop the big stores are plain atomic files under `<userData>/store`
 * (crates/august-runtime/src/store.rs). messageImageStore and
 * caseBookArchiveStore each carried their own copy of this bridge accessor
 * and of the FNV-1a truncation hash; this module is the one copy.
 */

/** The slice of `window.electronAPI.store` these stores use. */
export interface DesktopStoreBridge {
    read: (key: string) => Promise<{ ok: boolean; value?: string | null; error?: string }>;
    write: (key: string, value: string) => Promise<{ ok: boolean; error?: string }>;
    remove: (key: string) => Promise<{ ok: boolean; error?: string }>;
    list?: (prefix: string) => Promise<{ ok: boolean; keys?: string[]; error?: string }>;
}

/** The desktop bridge, or undefined on web / in a Node test. */
export const desktopStore = (): DesktopStoreBridge | undefined => {
    if (typeof window === 'undefined') return undefined;
    return (window as unknown as { electronAPI?: { store?: DesktopStoreBridge } }).electronAPI?.store;
};

/** FNV-1a, 8 hex digits: only ever used to keep a truncated segment unique. */
export const hash32 = (text: string): string => {
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i += 1) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
};
