/** Takes secrets and pictures out of what goes into a backup. The data on the device is not touched. */

import type { ProviderConfig } from '../../../types/provider';
import { redactMcpServersForExport } from '../../../utils/mcpClientCore';
import { PREF_KEYS } from '../PreferencesService';

const SECRET_HEADER_NAME_RE = /authorization|cookie|api-?key|token/i;
const IMAGE_MIME_RE = /^data:([^;,]+)/;

/** The trader's own tools may hold a login in their headers. Those headers are left out. */
const withoutSecretHeaders = (value: unknown): unknown => {
    if (!Array.isArray(value)) return value;
    return value.map(tool => {
        if (!tool || typeof tool !== 'object' || !tool.headers || typeof tool.headers !== 'object') return tool;
        const safe = Object.entries(tool.headers).filter(([name]) => !SECRET_HEADER_NAME_RE.test(name));
        return { ...tool, headers: Object.fromEntries(safe) };
    });
};

const withoutImage = (entry: unknown): unknown => {
    if (!entry || typeof entry !== 'object') return entry;
    const { image, ...rest } = entry as { image?: unknown; imageOmitted?: unknown };
    if (typeof image !== 'string' || !image) return entry;
    return {
        ...rest,
        imageOmitted: rest.imageOmitted ?? { bytes: image.length, mime: IMAGE_MIME_RE.exec(image)?.[1] ?? 'image' },
    };
};

/** A chat can hold many screenshots of over 1 MB. The backup only notes that they existed. */
const withoutChatImages = (value: unknown): unknown => {
    if (!Array.isArray(value)) return value;
    return value.map(session => {
        const entries = (session as { entries?: unknown } | null)?.entries;
        return Array.isArray(entries) ? { ...session, entries: entries.map(withoutImage) } : session;
    });
};

/** Every value goes through here on its way into a backup. */
export const redactForBackup = (key: string, value: unknown): unknown => {
    if (key === 'desk_tools_forged_v1') return withoutSecretHeaders(value);
    if (key.startsWith('mcp_servers_v1')) return redactMcpServersForExport(value);
    if (key.startsWith('trade_chat_sessions_v1')) return withoutChatImages(value);
    if (key === PREF_KEYS.PROVIDER_CONFIGS && Array.isArray(value)) {
        return value.map((provider: ProviderConfig) => ({ ...provider, apiKey: '' }));
    }
    return value;
};
