/**
 * ExportService - Cross-platform data export
 * Uses Capacitor Filesystem + Share API for Android/iOS, blob download for web
 */

import { Share } from '@capacitor/share';
import { Filesystem, Directory, Encoding } from '@capacitor/filesystem';
import { isNativePlatform } from './runtimePlatform';
import { devLog } from '../../utils/devLog';

/** On a phone the file goes to the cache folder and is shared. In a browser it is downloaded. */
export const exportTextAsFile = async (
    content: string,
    filename: string
): Promise<{ success: boolean; error?: string }> => {
    if (isNativePlatform()) {
        return exportNative(content, filename);
    }
    return exportWeb(content, filename);
};

export const exportDataAsFile = async (
    data: unknown,
    filename: string
): Promise<{ success: boolean; error?: string }> => {
    const jsonContent = JSON.stringify(data, null, 2);

    if (isNativePlatform()) {
        return exportNative(jsonContent, filename);
    } else {
        return exportWeb(jsonContent, filename);
    }
};

/**
 * Native export using Capacitor Filesystem + Share API
 * Writes file to cache directory first, then shares via file URI
 * This avoids Android's intent size limit (~1MB) that causes crashes
 */
const exportNative = async (
    content: string,
    filename: string
): Promise<{ success: boolean; error?: string }> => {
    try {
        devLog('[ExportService] Writing file to cache directory...');

        // Step 1: Write file to cache directory
        const result = await Filesystem.writeFile({
            path: filename,
            data: content,
            directory: Directory.Cache,
            encoding: Encoding.UTF8,
        });

        devLog('[ExportService] File written:', result.uri);

        // Step 2: Share the file URI instead of raw text
        // This avoids the intent size limit that crashes the app
        try {
            await Share.share({
                title: `August Backup`,
                url: result.uri, // Share file URI, not text
                dialogTitle: 'Save or Share Your Backup',
            });

            devLog('[ExportService] Share dialog opened successfully');
            return { success: true };
        } catch (shareError) {
            // Check for share cancellation (not an error)
            if ((shareError as { message?: string }).message?.includes('cancel') || (shareError as { message?: string }).message?.includes('abort') || (shareError as { message?: string }).message?.includes('dismiss')) {
                return { success: true }; // User cancelled, not an error
            }

            // If share fails, try to copy to downloads as fallback
            console.warn('[ExportService] Share failed, trying fallback copy:', shareError);
            return await fallbackCopyToDownloads(content, filename);
        }
    } catch (error) {
        console.error('[ExportService] Native export failed:', error);

        // Final fallback: Try text-based share with truncation warning
        return {
            success: false,
            error: `Export failed: ${(error as { message?: string }).message || 'Unknown error'}. Try reducing trade log size.`,
        };
    }
};

/**
 * Fallback: Copy content to clipboard with instructions
 */
const fallbackCopyToDownloads = async (
    content: string,
    filename: string
): Promise<{ success: boolean; error?: string }> => {
    try {
        // Try to write to Documents directory (more accessible)
        await Filesystem.writeFile({
            path: `Download/${filename}`,
            data: content,
            directory: Directory.ExternalStorage, // Public external storage
            encoding: Encoding.UTF8,
            recursive: true,
        });

        return {
            success: true,
            error: `Saved to Downloads folder: ${filename}`
        };
    } catch (downloadError) {
        console.error('[ExportService] Fallback also failed:', downloadError);

        // Last resort: Copy to clipboard
        try {
            if (navigator.clipboard && content.length < 1000000) {
                await navigator.clipboard.writeText(content);
                return {
                    success: true,
                    error: 'Backup copied to clipboard. Paste into a text file to save.'
                };
            }
        } catch (clipError) {
            console.error('[ExportService] Clipboard fallback failed:', clipError);
        }

        return {
            success: false,
            error: `Export failed. Data may be too large. Try exporting less data.`,
        };
    }
};

/**
 * Web export using blob download
 */
const exportWeb = async (
    content: string,
    filename: string
): Promise<{ success: boolean; error?: string }> => {
    try {
        devLog('[ExportService] Using blob download (Web)');

        const blob = new Blob([content], { type: 'application/json' });
        const url = URL.createObjectURL(blob);

        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        // Some WebViews cancel the download if the blob URL is revoked in the
        // same tick as click(). ActionsTab uses the same deferred revoke.
        setTimeout(() => URL.revokeObjectURL(url), 10_000);

        devLog('[ExportService] Web download initiated');
        return { success: true };
    } catch (error) {
        console.error('[ExportService] Web export failed:', error);
        return {
            success: false,
            error: `Export failed: ${(error as { message?: string }).message || 'Unknown error'}`,
        };
    }
};

/**
 * Check if the Share API is available
 */
export const canShare = async (): Promise<boolean> => {
    if (!isNativePlatform()) {
        return true; // Web can always use blob download
    }

    try {
        const result = await Share.canShare();
        return result.value;
    } catch {
        return false;
    }
};

import { getAllKeys, getPreference, getPreferenceObject, setPreference, setPreferenceObject, PREF_KEYS, listedKeyFor } from './PreferencesService';
import { readStore } from './storeBackend';
import { PROFILE_KEY_PREFIX } from './dbService';
import { getActiveUsername } from '../../utils/activeUser';
import { ProviderConfig } from '../../types/provider';
import { validateProviderUrl } from '../../utils/providerUrlValidation';
import { redactMcpServersForExport } from '../../utils/mcpClientCore';
import { saveProviderConfigs } from './ProviderConfigService';
import { CASE_ARCHIVE_KEY_PREFIX } from '../learning/caseBook/mergeCaseArchive';
import { resetForUserSwitch } from '../trade/chatStore';
import { readTrackingSnapshot } from '../tracking/positionStore';

/**
 * Every saved value passes through here on its way into a backup. A value may lose secrets or size, but never change
 * its meaning.
 */
const redactPreferenceValue = (key: string, value: unknown): unknown => {
    if (key === FORGED_TOOLS_PREF_KEY) return redactForgedTools(value);
    if (key.startsWith('mcp_servers_v1')) return redactMcpServersForExport(value);
    // Chat transcripts carry base64 screenshots; they travel as a stub, the rest
    // of the session verbatim (`stripChatSessionImages`).
    if (key.startsWith('trade_chat_sessions_v1')) return stripChatSessionImages(value);
    if (key !== PREF_KEYS.PROVIDER_CONFIGS || !Array.isArray(value)) return value;
    return value.map((provider: ProviderConfig) => ({
        ...provider,
        apiKey: '',
    }));
};

/** The trader's own tools may hold a login in their headers. Those headers are left out completely. */
const FORGED_TOOLS_PREF_KEY = 'desk_tools_forged_v1';
const SECRET_HEADER_NAME_RE = /authorization|cookie|api-?key|token/i;
const redactForgedTools = (value: unknown): unknown => {
    if (!Array.isArray(value)) return value;
    return value.map((tool) => {
        if (!tool || typeof tool !== 'object' || !tool.headers || typeof tool.headers !== 'object') return tool;
        const headers: Record<string, string> = { ...tool.headers };
        for (const name of Object.keys(headers)) {
            if (SECRET_HEADER_NAME_RE.test(name)) delete headers[name];
        }
        return { ...tool, headers };
    });
};

/**
 * Stores that write to `localStorage` directly and not through `PreferencesService`. In a browser both are the same
 * place, on a phone they are not, so a backup must read and restore these keys in `localStorage` itself.
 * The keys end in `_<user>` or `:<user>`. A store that nothing writes any more leaves this list. Not every key belongs
 * here, because browser storage is small. `scripts/check-contracts.cjs` checks that each prefix is in use and can be
 * restored. It can't notice a new store that is missing.
 */
/**
 * Keys that are left out of a backup on purpose: which page was open, and traces of crashes.
 * `tests/phase1CoreHygiene.test.ts` fails for a key that is in neither list.
 */
export const EPHEMERAL_LOCAL_STORAGE_KEYS: readonly string[] = [
    'august_surface_v1',
    'lastPromiseError',
    'lastGlobalError',
    'lastCrashError',
    'august.composer.promptHistory.v1',
];

export const RAW_LOCAL_STORAGE_PREFIXES: readonly string[] = [
    'profile_memory_v1',
    'learning_rules_v2',
    'agents_bots_v1',
    'agents_groups_v1',
    'model_performance_data',
    'rolling_window_data',
    'model_confidence_calibration',
    'confidence_calibration',
    'memory_amendments_v1',
    'august_harness_lessons_v1',
    'trader_learning_v1',
    'trader_learner_counter_v1',
    'august_starred_models_v1',
    // The width of the menu on the left.
    'nav_rail_width_v1',
    // The width of the right panel, one key per page.
    'right_panel_width_v1',
    // The width of the opened menu, and the height of the paper trading panel.
    'nav_rail_expanded_px_v1', 'august_paper_drawer_height_v1',
    // Trading data and small settings. The crash traces above stay out.
    'agent_threads_opened_v1',
    'desk_idle_motion_v1',
    'thinking_leak_bin_v1',
    'last_active_user',
    'approval_rules_v1',
    // Plain text, not JSON. `RAW_STRING_ENVELOPE` carries it.
    'trade_chat_active_v1',
    'trade_watches_v1',
    'trade_declines_v1',
    'trade_level_arms_v1',
    'trade_level_hits_v1',
    'trade_plan_fills_v1',
    'trade_drawings_v1',
    'trade_session_drawings_v1',
    // Where things stand on the page, and which switches are on.
    'august_chart_favorites_v1',
    'august_chart_favbar_pos_v1',
    'august_trade_mode_v1',
    'chart_indicators_v1',
    'conversation_pins_v1',
    'guard_day_latch_v1',
    'training_capture_v1_enabled',
    'trade_chat_sessions_v1',
    // The full tool results behind the rows of a chat.
    'trade_tool_payloads_v1',
    'desk_tools_forged_v1',
    'mcp_servers_v1',
    'trading_checklist_v1',
    'workspace_layout_v1',
    'august_bulk_delete_audit_v1',
    'august_model_picker_free_only_v1',
    'trade_tf_bar_v1',
    'harness_settings_v1',
    // The exchange whose prices are shown. Restoring without it would switch back to Binance unnoticed.
    'august_market_venue_v1',
    // The signals and how they ended.
    'signal_ledger_v1',
    // The log of the regular market scan.
    'candidate_log_v1',
    // What August taught itself from its graded calls (learning/deskReview): notes, lessons and rules.
    'desk_review_v1',
    'desk_rules_v1',
    // The trader's standing triggers and hand-off tasks (services/trade/
    // triggerService.ts + backgroundTasks.ts).
    'standing_triggers_v1',
    'background_tasks_v1',
    // How often each feature is used, for `npm run bench:usage`.
    'feature_usage_v1',
    // The plans that August follows, with their path and review.
    'tracked_positions_v1',
    'tracked_diagnoses_v1',
    'tracked_diagnosis_queue_v1',
    'session_plan_v1',
    'candidate_lessons_v1',
    'active_trading_rules_v1',
];

/**
 * The largest size of a small store in a backup. A bigger one is left out and reported, never cut. `EXPORT_KEY_CAPS`
 * holds the larger stores. It applies only to the keys above: the notebook may be up to 2 MB.
 */
export const EXPORT_RAW_KEY_CAP_BYTES = 512 * 1024;

/**
 * The largest size per store. Each is above the limit of the store itself, so a normal backup is never cut. A store
 * that is too large is left out and named, and the data on the device stays as it is.
 */
const EXPORT_KEY_CAPS: ReadonlyArray<{ prefix: string; bytes: number }> = [
    // The chat store's own file ceiling is 32 MiB on desktop; a backup must be
    // able to carry what the store can hold (chat images are stripped first).
    // The shared 512 KB raw-key cap is for small preference blobs, not this.
    { prefix: 'trade_chat_sessions_v1', bytes: 32 * 1024 * 1024 },
    // Kept apart from the chats, so that large results don't push chats out of the backup.
    { prefix: 'trade_tool_payloads_v1', bytes: 256 * 1024 },
    { prefix: 'trade_session_drawings_v1', bytes: 1024 * 1024 },
    { prefix: 'trade_session_model_v1', bytes: 1024 * 1024 },
    { prefix: 'desk_tools_forged_v1', bytes: 256 * 1024 },
    { prefix: 'trading_checklist_v1', bytes: 64 * 1024 },
    // The ledger's own store cap is 200 KiB (`LEDGER_BYTE_CAP`); the backup cap
    // sits just above it so a normally-pruned store is never left out, and a
    // corrupt oversized one is named rather than silently truncated.
    { prefix: 'signal_ledger_v1', bytes: 256 * 1024 },
    // Store cap is 480 KiB (`CANDIDATE_LOG_BYTE_CAP`); same headroom rule.
    { prefix: 'candidate_log_v1', bytes: 512 * 1024 },
    // Both stores are count-capped (30 reviews + 40 lessons; 40 rules).
    { prefix: 'desk_review_v1', bytes: 128 * 1024 },
    { prefix: 'desk_rules_v1', bytes: 128 * 1024 },
    // Count-capped: 12 triggers; 30 tasks × 8 checks.
    { prefix: 'standing_triggers_v1', bytes: 64 * 1024 },
    { prefix: 'background_tasks_v1', bytes: 128 * 1024 },
    // 120 days × 16 counters.
    { prefix: 'feature_usage_v1', bytes: 64 * 1024 },
    // The tracker's own caps are 240 path points + 60 context points per
    // position and 100 closed positions; 8 MiB carries a full store without
    // truncating, while still bounding a runaway backup.
    { prefix: 'tracked_positions_v1', bytes: 8 * 1024 * 1024 },
    { prefix: 'tracked_diagnoses_v1', bytes: 8 * 1024 * 1024 },
    { prefix: 'tracked_diagnosis_queue_v1', bytes: 256 * 1024 },
];

/** The placeholder that replaces an image payload in an EXPORT COPY. Text, order
 *  and metadata are untouched; the live key is never written with this. */
interface ExportedImageStub { bytes: number; mime: string }

const IMAGE_MIME_RE = /^data:([^;,]+)/;

/** A chat can hold many screenshots of over 1 MB. The backup only notes that they existed. */
const stripChatSessionImages = (value: unknown): unknown => {
    if (!Array.isArray(value)) return value;
    return value.map(session => {
        if (!session || typeof session !== 'object') return session;
        const s = session as { entries?: unknown };
        if (!Array.isArray(s.entries)) return session;
        return {
            ...session,
            entries: s.entries.map(entry => {
                if (!entry || typeof entry !== 'object') return entry;
                const e = entry as { image?: unknown; imageOmitted?: unknown };
                if (typeof e.image !== 'string' || !e.image) return entry;
                const stub: ExportedImageStub = {
                    bytes: e.image.length,
                    mime: IMAGE_MIME_RE.exec(e.image)?.[1] ?? 'image',
                };
                const { image: _image, ...rest } = e as { image?: unknown };
                return { ...rest, imageOmitted: e.imageOmitted ?? stub };
            }),
        };
    });
};

/** The scripts use this too. A key can end in `_<user>` or `:<user>`. */
export const isRawLocalStorageKey = (key: string): boolean =>
    RAW_LOCAL_STORAGE_PREFIXES.some(p =>
        key === p || key.startsWith(`${p}_`) || key.startsWith(`${p}:`));

/**
 * Wraps a value that is plain text and not JSON, such as a name or a flag, so that a restore writes it back without
 * quotes. It is found only in backups.
 */
export const RAW_STRING_ENVELOPE = '__augustRawLocalStorageString';

const rawStringEnvelope = (value: string): Record<string, string> => ({ [RAW_STRING_ENVELOPE]: value });

const isRawStringEnvelope = (value: unknown): value is Record<string, string> =>
    typeof value === 'object' && value !== null
    && typeof (value as Record<string, unknown>)[RAW_STRING_ENVELOPE] === 'string';

/** The value as the store itself reads it. Null when it is nowhere. */
/**
 * On the desktop these are files, one per chat, so they are read through `storeBackend`. An old copy in `localStorage`
 * must not win over the file.
 */
const STOREBACKED_DRAWING_PREFIXES: readonly string[] = [
    'trade_session_drawings_v1_',
    'trade_session_model_v1_',
];

/** The tracker's dedicated store: FILE-backed on desktop, SQLite on native,
 *  and therefore invisible to both generic sweeps. The explicit loop below
 *  reads it through `readTrackingSnapshot`, the tracker's own backend. */
const TRACKED_STORE_PREFIXES: readonly string[] = [
    'tracked_positions_v1_',
    'tracked_diagnoses_v1_',
    'tracked_diagnosis_queue_v1_',
];

const readSweptValue = async (key: string): Promise<unknown> => {
    if (STOREBACKED_DRAWING_PREFIXES.some(prefix => key.startsWith(prefix))) {
        const res = await readStore(key);
        if (res.ok && res.value !== null) {
            try { return JSON.parse(res.value); } catch { /* corrupt store → fall through */ }
        }
        // Without a readable file, the old copy in `localStorage` is better than nothing.
    }
    // These stores never write to Preferences, so a copy there is always older.
    if (isRawLocalStorageKey(key)) {
        try {
            const raw = typeof localStorage === 'undefined'
                ? null
                : localStorage.getItem(key);
            if (raw !== null) {
                try {
                    return JSON.parse(raw);
                } catch {
                    // Plain bytes (a username, a session id, a flag). Carry the
                    // exact string instead of dropping the key or corrupting it.
                    return rawStringEnvelope(raw);
                }
            }
        } catch { /* fall through to the Preferences copy */ }
    }
    return getPreferenceObject(key);
};

/** In a browser this writes the same key again. */
const mirrorToLocalStorage = (key: string, value: unknown): void => {
    if (!isRawLocalStorageKey(key)) return;
    try {
        if (typeof localStorage === 'undefined') return;
        localStorage.setItem(key, isRawStringEnvelope(value)
            ? value[RAW_STRING_ENVELOPE]
            : JSON.stringify(value));
    } catch (e) {
        // Quota here is not a restore failure: the Preferences copy is written
        // and reported. Say so, rather than marking the key failed.
        console.warn(`[ExportService] Mirrored write to localStorage skipped for ${key}:`, e);
    }
};

const byteLength = (s: string): number =>
    (typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(s).length : s.length);

/** Put one swept value into the backup, applying the per-store cap. A capped
 *  store is LEFT OUT with a notice rather than truncated: a backup that silently
 *  lost the transcripts is worse than one that says it did. */
const putSweptValue = (
    backup: Record<string, unknown>,
    notices: string[],
    key: string,
    raw: unknown,
): void => {
    const value = redactPreferenceValue(key, raw);
    const cap = EXPORT_KEY_CAPS.find(c => key.startsWith(c.prefix));
    if (cap) {
        const bytes = byteLength(JSON.stringify(value));
        if (bytes > cap.bytes) {
            notices.push(`${key}: NOT IN THIS BACKUP — ${bytes} bytes is over the ${cap.bytes}-byte cap${key.startsWith('trade_chat_sessions_v1') ? ' even after images were stripped' : ''}`);
            return;
        }
    }
    backup[key] = value;
};

type ChatSessionLike = { id?: unknown; entries?: unknown };

const sessionIdOf = (s: unknown): string | null =>
    typeof (s as ChatSessionLike | null)?.id === 'string' ? (s as { id: string }).id : null;

/** Does this live session still hold image bytes the backup deliberately dropped? */
const hasImageBytes = (s: unknown): boolean => {
    const entries = (s as ChatSessionLike | null)?.entries;
    return Array.isArray(entries) && entries.some(e =>
        typeof (e as { image?: unknown } | null)?.image === 'string'
        && (e as { image: string }).image.length > 0);
};

/**
 * A backup has no screenshots. A chat on this device that has some is kept, a missing chat is added, and one without
 * screenshots takes the text from the backup. The result may hold more chats than the usual limit. The next save trims
 * it.
 */
export const mergeChatSessionsWithLive = async (key: string, backupValue: unknown): Promise<unknown> => {
    if (!Array.isArray(backupValue)) return backupValue;
    let live: unknown = null;
    // On desktop the live sessions are in storeBackend files, not localStorage;
    // the localStorage copy is a deliberate legacy mirror and can be older.
    // Read the canonical preference/store path first, then fall back to web.
    try {
        const stored = await getPreference(key);
        if (stored !== null) live = JSON.parse(stored);
    } catch { live = null; }
    if (live === null || live === undefined) {
        try {
            live = typeof localStorage === 'undefined' ? null : JSON.parse(localStorage.getItem(key) ?? 'null');
        } catch { live = null; }
    }
    if (!Array.isArray(live) || live.length === 0) return backupValue;

    const merged: unknown[] = [...live];
    for (const session of backupValue) {
        const id = sessionIdOf(session);
        const existing = id === null ? undefined : live.find(s => sessionIdOf(s) === id);
        if (existing && hasImageBytes(existing)) continue;
        const at = merged.findIndex(s => sessionIdOf(s) === id);
        if (at >= 0) merged[at] = session; else merged.push(session);
    }
    return merged;
};

/**
 * Export all preference keys as a supplementary backup
 * This captures settings that aren't in database
 */
export const exportPreferencesData = async (): Promise<Record<string, unknown>> => {
    const backup: Record<string, unknown> = {};
    const notices: string[] = [];

    // Get all values from PreferencesService (handles native/web abstraction)
    const keysToBackup = Object.values(PREF_KEYS);

    for (const key of keysToBackup) {
        try {
            const value = await readSweptValue(key);
            if (value !== null) {
                putSweptValue(backup, notices, key, value);
            }
        } catch (e) {
            console.warn(`[ExportService] Failed to export key ${key}:`, e);
        }
    }

    // Keys that end in a user name are in no fixed list, so all keys are read, from `localStorage` and from
    // Preferences. On a phone the two differ.
    try {
        const swept = new Set<string>();
        for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i);
            if (key) swept.add(key);
        }
        try {
            for (const key of await getAllKeys()) swept.add(key);
        } catch { /* The keys from `localStorage` are still there. */ }
        // On the desktop the same key can be listed twice, once in the spelling of its file. The normal spelling wins,
        // because only that one leads to the newest data.
        const byAddress = new Map<string, string>();
        for (const key of swept) {
            if (!key) continue;
            // Lists every profile on this computer. A profile has its own place in the backup, and those of others
            // don't belong in it.
            if (key.startsWith(PROFILE_KEY_PREFIX)) continue;
            const address = listedKeyFor(key);
            if (!byAddress.has(address) || byAddress.get(address) === address) byAddress.set(address, key);
        }
        for (const key of byAddress.values()) {
            if (keysToBackup.includes(key)) continue;
            const value = await readSweptValue(key);
            if (value !== null) {
                putSweptValue(backup, notices, key, value);
            }
        }
    } catch (e) {
        console.warn('[ExportService] Per-user key sweep failed:', e);
    }

    // On the desktop the chats and drawings are files that the lists above don't name. They are read here and replace
    // what was found there. The same file in its other spelling is dropped.
    const putSessionStore = (key: string, value: unknown): void => {
        const twin = listedKeyFor(key);
        if (twin !== key) delete backup[twin];
        putSweptValue(backup, notices, key, value);
    };
    try {
        const user = getActiveUsername();
        const chatKey = `trade_chat_sessions_v1_${user}`;
        const sessionsRes = await readStore(chatKey);
        const parsed = sessionsRes.ok && sessionsRes.value ? JSON.parse(sessionsRes.value) : null;
        const sessions = Array.isArray(parsed) ? parsed : [];
        if (Array.isArray(parsed)) putSessionStore(chatKey, parsed);
        for (const sid of sessions.map(sessionIdOf).filter((v): v is string => !!v)) {
            for (const prefix of STOREBACKED_DRAWING_PREFIXES) {
                const key = `${prefix}${user}_${sid}`;
                const value = await readSweptValue(key);
                if (value !== null) putSessionStore(key, value);
            }
        }
    } catch (e) {
        console.warn('[ExportService] Session-store sweep failed:', e);
    }

    // The tracker's dedicated store is not part of the profile blob. Read it
    // through its OWN backend: on native that is SQLite, which `readStore`
    // cannot see.
    try {
        const user = getActiveUsername();
        const snapshot = await readTrackingSnapshot(user);
        if (!snapshot.ok) {
            console.warn('[ExportService] Tracker-store read failed:', snapshot.error);
        } else {
            for (const prefix of TRACKED_STORE_PREFIXES) {
                const kind = prefix.replace(/^tracked_/, '').replace(/_v1_$/, '') as keyof typeof snapshot.snapshot;
                const raw = snapshot.snapshot[kind];
                if (raw === null) continue;
                try {
                    putSweptValue(backup, notices, `${prefix}${user}`, JSON.parse(raw));
                } catch {
                    console.warn(`[ExportService] Tracker ${kind} is not JSON; left out of the backup.`);
                }
            }
        }
    } catch (e) {
        console.warn('[ExportService] Tracker-store sweep failed:', e);
    }

    // The archive of old trades is in a database of its own. Without it a restored August would forget what it learned.
    try {
        const { listCaseArchiveRecords } = await import('../learning/caseBook/caseArchiveStore');
        const records = await listCaseArchiveRecords();
        for (const [key, value] of Object.entries(records)) {
            putSweptValue(backup, notices, key, value);
        }
    } catch (e) {
        console.warn('[ExportService] Case-book archive export failed:', e);
    }

    // Only present when something was left out. Restores skip it as an
    // un-allow-listed key, which is what makes the omission visible on both ends
    // instead of a silent hole in the backup.
    if (notices.length) backup._backup_notices = notices;

    return backup;
};

/**
 * The keys that a restore may write. A backup file could be made by someone else, so unknown keys are skipped and
 * reported.
 */
const RESTORABLE_PREFERENCE_KEYS: ReadonlySet<string> = new Set<string>([
    ...(Object.values(PREF_KEYS) as string[]),
    // Settings that are not in `PREF_KEYS`.
    'model_catalog_sweep_v1',
    'session_usage_v1',
    'trading_checklist_v1',
    'memory_amendments_v1',
    'august_harness_lessons_v1',
    'thinking_leak_bin_v1',
]);

/** Prefix-matched namespaces for dynamic/scoped keys. */
const RESTORABLE_PREFERENCE_KEY_PREFIXES: readonly string[] = [
    // Learning / memory (username-scoped)
    'memory_files_v1_',
    'memory_files_v2_',
    'memory_files_corrupt_v1_',
    'memory_injections_v1_',
    'learning_rules_v2_',
    'global_learning_state_',
    'rl_signals_data',
    'profile_memory_v1',
    'august_starred_models_v1',
    'monthly_report_v1_',
    'meta_calibration_v1_',
    'regime_ledger_v1_',
    'preflight_results_v1_',
    // Historical lifecycle keys remain restorable but have no active consumers.
    'skill_graveyard_v1_',
    'strategy_regime_matrix_v1_',
    'weekly_review_v1_',
    'weekly_rollup_v1_',
    'pass_mining_v1_',
    'skill_veto_ledger_v1_',
    'belief_challenge_v1_',
    'learning_proposals_v1',
    'skill_drafts_v1',
    'session_review_counter_v1',
    'session_review_drafted_v1',
    'session_review_open_theses_v1',
    'session_review_resolver_v1',
    'trader_learning_v1',
    'trader_learner_counter_v1',
    'supervisor_auto_v1',
    'supervisor_last_run_v1',
    'learning_judge_gate_v1_',
    'learning_measure_v1_',
    // The signals and how they ended.
    'signal_ledger_v1',
    // The log of the regular market scan.
    'candidate_log_v1',
    // The desk's self-review and its shadow-tested rules.
    'desk_review_v1',
    'desk_rules_v1',
    // Standing triggers and background tasks.
    'standing_triggers_v1',
    'background_tasks_v1',
    'feature_usage_v1',
    // The plans that August follows.
    'tracked_positions_v1_',
    'tracked_diagnoses_v1_',
    'tracked_diagnosis_queue_v1_',
    'session_plan_v1_',
    'candidate_lessons_v1_',
    'active_trading_rules_v1_',
    // When each skill was last revised. Without it, a skill would be revised again for the same trades.
    'skill_revision_state_v1:',
    // The trader's own instructions. Older backups can also hold automations, which no longer exist and are ignored.
    'prompt_overrides_v1_',
    'strategy_docs_v1_',
    'automations_v1_',
    'automation_runs_v1_',
    'automation_last_seen_v1_',
    // Trading surface (watches, levels, chat sessions, drawings)
    'trade_level_hits_v1',
    'trade_level_arms_v1',
    'trade_plan_fills_v1',
    'trade_watches_v1',
    'trade_declines_v1',
    'trade_chat_sessions_v1_',
    'trade_chat_active_v1_',
    'trade_drawings_v1_',
    'trade_session_drawings_v1_',
    'trade_session_model_v1_',
    'trade_tf_bar_v1',
    // Where things stand on the page, and which switches are on.
    'august_chart_favorites_v1',
    'august_chart_favbar_pos_v1',
    'august_trade_mode_v1',
    'chart_indicators_v1',
    'conversation_pins_v1',
    'guard_day_latch_v1',
    'training_capture_v1_enabled',
    'august_market_venue_v1_',
    'workspace_layout_v1',
    'august_bulk_delete_audit_v1',
    'august_model_picker_free_only_v1',
    // Bots / agents / desk
    'agents_bots_v1',
    'agents_groups_v1',
    'agent_threads_opened_v1',
    'desk_tools_forged_v1',
    'mcp_servers_v1_',
    // The paper broker's account and its trade log (`paper_account_v1_<user>`,
    // services/paper/PaperBrokerService). The export sweep already carries it;
    // without this prefix a restore returned the fills but not the account
    // that owns them.
    'paper_account_v1_', 'global_memory_v1', 'profile_memory_ext_v1_',
    'desk_idle_motion_v1',
    // Whatever a backup holds must be accepted here. `scripts/check-contracts.cjs` compares the two lists.
    'model_confidence_calibration',
    'approval_rules_v1',
    'trade_tool_payloads_v1',
    'nav_rail_width_v1',
    'nav_rail_expanded_px_v1', 'august_paper_drawer_height_v1',
    'right_panel_width_v1',
    // Shell / misc app state
    'harness_settings_v1',
    'book_drafts_seeded_v1',
    'august_active_user',
    'last_active_user',
    'august_sidebar_pane',
    // Per-user variants of PREF_KEYS values (`<key>_<username>`)
    'data_version_',
    'last_session_',
    'last_trade_count_',
];

export const isRestorablePreferenceKey = (key: string): boolean =>
    RESTORABLE_PREFERENCE_KEYS.has(key) ||
    RESTORABLE_PREFERENCE_KEY_PREFIXES.some(prefix =>
        // A desktop backup lists file-backed keys under their ESCAPED spelling
        // (PreferencesService.getAllKeys → listedKeyFor), so a `:`-scoped or
        // username-scoped key would be skipped by a canonical-prefix-only match.
        key.startsWith(prefix) || key.startsWith(listedKeyFor(prefix)));

/** Outcome of an importPreferencesData run (returned + logged; callers may ignore). */
export interface ImportPreferencesReport {
    /** Allowed keys successfully persisted. */
    keysWritten: number;
    /** Keys that a restore may not write. */
    skippedKeys: string[];
    /** Allowed keys whose write threw (restore was partial). */
    failedKeys: string[];
    /** Provider entries accepted into provider_configs_v1. */
    providersImported: number;
    /** Provider entries dropped for an unparseable/invalid baseUrl or shape. */
    providersDropped: number;
    /** Entries that inherited the live key (backup pointed at the same endpoint). */
    providersKeyGrafted: number;
    /** Kept without a key, so the trader has to enter it again. */
    providersRequiringKeyReentry: number;
}

/**
 * Adds the providers of a backup to the current ones. A made-up backup could name a known provider with another address
 * and so send the trader's key there.
 * - An address that `validateProviderUrl` refuses drops the entry.
 * - The current key is kept only when the address is exactly the same.
 * - With another address, or without one, the key is empty and has to be entered again.
 */
const mergeProviderConfigsForImport = async (
    backupProviders: unknown[],
    existing: ProviderConfig[],
): Promise<{ merged: ProviderConfig[]; dropped: number; grafted: number; reentry: number }> => {
    const merged: ProviderConfig[] = [];
    let dropped = 0;
    let grafted = 0;
    let reentry = 0;

    // Normalize an endpoint for same-host comparison: validated → normalized
    // URL, absent/empty → '', present-but-invalid → null (never equal).
    const normalizeEndpoint = (baseUrl: string): string | null => {
        if (!baseUrl) return '';
        const validation = validateProviderUrl(baseUrl);
        return validation.valid ? validation.normalizedUrl : null;
    };

    for (const raw of backupProviders) {
        if (!raw || typeof raw !== 'object' || typeof (raw as { id?: unknown }).id !== 'string') {
            dropped += 1;
            continue;
        }
        const provider = raw as ProviderConfig;
        const rawBaseUrl = typeof provider.baseUrl === 'string' ? provider.baseUrl.trim() : '';

        let normalizedBackupUrl: string | null = null;
        if (rawBaseUrl) {
            const validation = validateProviderUrl(rawBaseUrl);
            if (!validation.valid) {
                console.warn(`[ExportService] Dropped imported provider "${provider.id}": invalid baseUrl (${validation.message})`);
                dropped += 1;
                continue;
            }
            normalizedBackupUrl = validation.normalizedUrl;
        }

        const current = existing.find(item => item?.id === provider.id);
        const currentBaseUrl = typeof current?.baseUrl === 'string' ? current.baseUrl.trim() : '';

        const backupKey = typeof provider.apiKey === 'string' ? provider.apiKey.trim() : '';
        if (backupKey) {
            // A key in the backup is used only for a new provider or for the same address. Otherwise it is cleared.
            const currentNormalized = normalizeEndpoint(currentBaseUrl);
            const backupNormalized = normalizeEndpoint(rawBaseUrl);
            const endpointChanged = Boolean(current) && currentNormalized !== backupNormalized;
            if (endpointChanged) {
                console.warn(`[ExportService] Cleared backup key for "${provider.id}": backup baseUrl differs from the live config's (restore will ask for the key)`);
                merged.push({ ...provider, baseUrl: normalizedBackupUrl ?? provider.baseUrl, apiKey: '' });
                reentry += 1;
            } else {
                merged.push({ ...provider, baseUrl: normalizedBackupUrl ?? provider.baseUrl });
            }
            continue;
        }

        // Empty backup key (the normal redacted case). Graft the live key only
        // when both sides validate to the SAME endpoint.
        const currentKey = typeof current?.apiKey === 'string' ? current.apiKey : '';
        const currentNormalized = normalizeEndpoint(currentBaseUrl);
        if (
            currentKey &&
            normalizedBackupUrl &&
            currentNormalized &&
            currentNormalized === normalizedBackupUrl
        ) {
            merged.push({ ...provider, baseUrl: normalizedBackupUrl, apiKey: currentKey });
            grafted += 1;
        } else {
            if (currentKey) reentry += 1; // would have been grafted pre-fix
            merged.push({ ...provider, apiKey: '' });
        }
    }

    return { merged, dropped, grafted, reentry };
};

/**
 * A restored `stdio` server would start a program on this computer, so it is always turned off. The trader can turn it
 * on in Settings. Servers with a web address stay as they were.
 */
const disarmRestoredStdioServers = (value: unknown): unknown => {
    if (!Array.isArray(value)) return value;
    return value.map(row => {
        if (!row || typeof row !== 'object') return row;
        const entry = row as { transport?: unknown; enabled?: unknown };
        return entry.transport === 'stdio' ? { ...entry, enabled: false } : row;
    });
};

/** Writes only the keys that are allowed and reports what was left out. */
export const importPreferencesData = async (
    backup: Record<string, unknown>,
): Promise<ImportPreferencesReport> => {
    const report: ImportPreferencesReport = {
        keysWritten: 0,
        skippedKeys: [],
        failedKeys: [],
        providersImported: 0,
        providersDropped: 0,
        providersKeyGrafted: 0,
        providersRequiringKeyReentry: 0,
    };

    for (const [key, value] of Object.entries(backup)) {
        try {
            // The case-book archive is not a Preferences row: it belongs to its
            // own IndexedDB store. Intercept it BEFORE the allow-list, which is
            // about what may be written into Preferences.
            if (key.startsWith(`${CASE_ARCHIVE_KEY_PREFIX}:`)) {
                const { restoreCaseArchive } = await import('../learning/caseBook/caseArchiveStore');
                const restored = await restoreCaseArchive(key, value);
                if (restored.ok) report.keysWritten += 1;
                else {
                    report.failedKeys.push(key);
                    console.warn(`[ExportService] Case-book archive restore failed for ${key}: ${restored.error ?? 'unknown'}`);
                }
                continue;
            }
            if (!isRestorablePreferenceKey(key)) {
                console.warn(`[ExportService] Skipped non-allow-listed backup key: ${key}`);
                report.skippedKeys.push(key);
                continue;
            }
            if (key === PREF_KEYS.PROVIDER_CONFIGS && Array.isArray(value)) {
                const existing = await getPreferenceObject<ProviderConfig[]>(key) || [];
                const { merged, dropped, grafted, reentry } = await mergeProviderConfigsForImport(value, existing);
                // `saveProviderConfigs` encrypts the keys. A direct write would leave them readable on disk.
                await saveProviderConfigs(merged);
                report.keysWritten += 1;
                report.providersImported = merged.length;
                report.providersDropped = dropped;
                report.providersKeyGrafted = grafted;
                report.providersRequiringKeyReentry = reentry;
                continue;
            }
            // Screenshots on the device are kept. Both stores get the same result.
            const mergedValue = key.startsWith('trade_chat_sessions_v1')
                ? await mergeChatSessionsWithLive(key, value)
                : value;
            const writeValue = key.startsWith('mcp_servers_v1_')
                ? disarmRestoredStdioServers(mergedValue)
                : mergedValue;
            if (isRawStringEnvelope(writeValue)) {
                // The store reads plain text, so it is written without quotes.
                await setPreference(key, writeValue[RAW_STRING_ENVELOPE]);
                mirrorToLocalStorage(key, writeValue);
                report.keysWritten += 1;
                continue;
            }
            if (typeof writeValue === 'object') {
                await setPreferenceObject(key, writeValue);
            } else {
                // If it's a string, we might need setPreference, but setPreferenceObject handles objects
                // wrapper might be needed if base is string
                await setPreferenceObject(key, writeValue);
            }
            // The place where the store reads it.
            mirrorToLocalStorage(key, writeValue);
            report.keysWritten += 1;
        } catch (error) {
            console.error(`[ExportService] Failed to import key ${key}:`, error);
            report.failedKeys.push(key);
        }
    }

    // A restore of the file-backed session stores replaced bytes under the
    // running caches. Re-prime the chat store and drop the drawings mirror so
    // the next read is the restored file, not the pre-import copy.
    const restoredSessionStores = Object.keys(backup).some(k =>
        k.startsWith('trade_chat_sessions_v1')
        || k.startsWith('trade_session_drawings_v1_')
        || k.startsWith('trade_session_model_v1_'));
    if (restoredSessionStores && report.keysWritten > 0) {
        try {
            const [{ primeChatSessions }, { resetDrawingsCache }] = await Promise.all([
                import('../trade/chatSessions'),
                import('../trade/chartDrawings'),
            ]);
            await primeChatSessions(getActiveUsername());
            resetForUserSwitch();
            resetDrawingsCache();
        } catch (e) {
            console.warn('[ExportService] Post-restore session cache refresh failed:', e);
        }
    }

    if (report.skippedKeys.length || report.failedKeys.length || report.providersDropped || report.providersRequiringKeyReentry) {
        console.warn('[ExportService] importPreferencesData report:', report);
    }
    return report;
};
