/** The desktop app's file store, for data too big for localStorage. One file per key, text only. */

export interface DesktopStoreBridge {
    read: (key: string) => Promise<{ ok: boolean; value?: string | null; error?: string }>;
    write: (key: string, value: string) => Promise<{ ok: boolean; error?: string }>;
    remove: (key: string) => Promise<{ ok: boolean; error?: string }>;
    list?: (prefix: string) => Promise<{ ok: boolean; keys?: string[]; error?: string }>;
}

/** Undefined on the web and in tests. */
export const desktopStore = (): DesktopStoreBridge | undefined => {
    if (typeof window === 'undefined') return undefined;
    return (window as unknown as { electronAPI?: { store?: DesktopStoreBridge } }).electronAPI?.store;
};

/** A short code (FNV-1a) that keeps a shortened file name unique. */
export const hash32 = (text: string): string => {
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i += 1) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
};
