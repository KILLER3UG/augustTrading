import type { ProviderConfig } from '../../../types/provider';
import { getActiveUsername } from '../../../utils/activeUser';
import { CASE_ARCHIVE_KEY_PREFIX } from '../../learning/caseBook/mergeCaseArchive';
import { resetForUserSwitch } from '../../trade/chatStore';
import { getPreferenceObject, PREF_KEYS } from '../PreferencesService';
import { saveProviderConfigs } from '../ProviderConfigService';
import { DRAWING_PREFIXES, isRestorablePreferenceKey } from './backupKeys';
import { mergeChatSessionsWithLive } from './mergeChatSessions';
import { mergeProviders } from './mergeProviders';
import { restoreValue } from './rawStorage';

const CHATS = 'trade_chat_sessions_v1';

export interface ImportPreferencesReport {
    keysWritten: number;
    /** Keys that a restore may not write. */
    skippedKeys: string[];
    failedKeys: string[];
    providersImported: number;
    /** Left out for an address that isn't allowed. */
    providersDropped: number;
    /** Kept the key that is on this device. */
    providersKeyGrafted: number;
    /** Kept without a key, so the trader has to enter it again. */
    providersRequiringKeyReentry: number;
}

/**
 * A restored `stdio` server would start a program on this computer, so it is always turned off. The trader can turn it
 * on in Settings. Servers with a web address stay as they were.
 */
const withoutLocalPrograms = (value: unknown): unknown => {
    if (!Array.isArray(value)) return value;
    return value.map(row => ((row as { transport?: unknown } | null)?.transport === 'stdio' ? { ...row, enabled: false } : row));
};

const restoreArchive = async (key: string, value: unknown): Promise<void> => {
    const { restoreCaseArchive } = await import('../../learning/caseBook/caseArchiveStore');
    const { ok, error } = await restoreCaseArchive(key, value);
    if (!ok) throw new Error(`Case-book archive restore failed: ${error ?? 'unknown'}`);
};

const restoreProviders = async (key: string, backup: unknown[], report: ImportPreferencesReport): Promise<void> => {
    const current = await getPreferenceObject<ProviderConfig[]>(key) || [];
    const { merged, dropped, grafted, reentry } = mergeProviders(backup, current);
    // It encrypts the keys. A direct write would leave them readable on disk.
    await saveProviderConfigs(merged);
    report.providersImported = merged.length;
    report.providersDropped = dropped;
    report.providersKeyGrafted = grafted;
    report.providersRequiringKeyReentry = reentry;
};

/** August keeps this choice in memory, where a restored "Paused" would go unnoticed until the next start. */
const restoreAutonomy = async (key: string, value: unknown): Promise<void> => {
    await restoreValue(key, value);
    const { reloadAutonomy } = await import('../../trade/autonomySettings');
    await reloadAutonomy();
};

const restoreKey = async (key: string, value: unknown, report: ImportPreferencesReport): Promise<void> => {
    if (key.startsWith(`${CASE_ARCHIVE_KEY_PREFIX}:`)) return restoreArchive(key, value);
    if (key === PREF_KEYS.PROVIDER_CONFIGS && Array.isArray(value)) return restoreProviders(key, value, report);
    if (key.startsWith(CHATS)) return restoreValue(key, await mergeChatSessionsWithLive(key, value));
    if (key.startsWith('mcp_servers_v1_')) return restoreValue(key, withoutLocalPrograms(value));
    if (key.startsWith('autonomy_settings_v1_')) return restoreAutonomy(key, value);
    return restoreValue(key, value);
};

/** The open chats and drawings are copies of what was just replaced. */
const reloadChatsAndDrawings = async (): Promise<void> => {
    try {
        const [{ primeChatSessions }, { resetDrawingsCache }] = await Promise.all([
            import('../../trade/chatSessions'),
            import('../../trade/chartDrawings'),
        ]);
        await primeChatSessions(getActiveUsername());
        resetForUserSwitch();
        resetDrawingsCache();
    } catch (error) {
        console.warn('[ExportService] Post-restore session cache refresh failed:', error);
    }
};

/** Writes only the keys that are allowed and reports what was left out. */
export const importPreferencesData = async (backup: Record<string, unknown>): Promise<ImportPreferencesReport> => {
    const report: ImportPreferencesReport = {
        keysWritten: 0, skippedKeys: [], failedKeys: [],
        providersImported: 0, providersDropped: 0, providersKeyGrafted: 0, providersRequiringKeyReentry: 0,
    };
    for (const [key, value] of Object.entries(backup)) {
        if (!key.startsWith(`${CASE_ARCHIVE_KEY_PREFIX}:`) && !isRestorablePreferenceKey(key)) {
            report.skippedKeys.push(key);
            continue;
        }
        try {
            await restoreKey(key, value, report);
            report.keysWritten += 1;
        } catch (error) {
            console.error(`[ExportService] Failed to import key ${key}:`, error);
            report.failedKeys.push(key);
        }
    }
    const hasChatsOrDrawings = Object.keys(backup).some(key => [CHATS, ...DRAWING_PREFIXES].some(p => key.startsWith(p)));
    if (hasChatsOrDrawings && report.keysWritten > 0) await reloadChatsAndDrawings();

    if (report.skippedKeys.length || report.failedKeys.length || report.providersDropped || report.providersRequiringKeyReentry) {
        console.warn('[ExportService] importPreferencesData report:', report);
    }
    return report;
};
