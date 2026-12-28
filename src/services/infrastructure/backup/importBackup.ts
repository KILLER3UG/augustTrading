/** Reads the files that `exportBackupToFile` writes. */

import { isNativePlatform } from '../runtimePlatform';
import { IMPORTED_PREFIX, safeName, type BackupContent, type BackupMetadata } from './backup';
import { backupStore } from './backupStore';

interface ImportPreview {
    username: string;
    conversationCount: number;
    messageCount: number;
    tradeCount: number;
}

export interface ImportOutcome {
    ok: boolean;
    error?: string;
    /** What is wrong with the file. */
    errors?: string[];
    preview?: ImportPreview;
    /** What the file doesn't have. */
    limitations?: string[];
    metadata?: BackupMetadata;
}

interface ExportedFile {
    username: string;
    conversations?: Array<{ messages: unknown[] }>;
    tradeLog?: unknown[];
    _backupExportedAt?: unknown;
    _preferencesBackup?: unknown;
}

const problemsOf = (input: unknown): string[] => {
    if (!input || typeof input !== 'object') return ['Invalid data format - expected JSON object'];
    const { username, conversations, tradeLog, settings } = input as Record<string, unknown>;
    const problems: string[] = [];
    if (!username || typeof username !== 'string') problems.push('Missing or invalid username');
    if (conversations && !Array.isArray(conversations)) problems.push('conversations must be an array');
    if (tradeLog && !Array.isArray(tradeLog)) problems.push('tradeLog must be an array');
    if (settings && typeof settings !== 'object') problems.push('settings must be an object');
    if (Array.isArray(conversations)) {
        conversations.forEach((conversation: Record<string, unknown> | null, i) => {
            if (!conversation?.id || !conversation.title) problems.push(`Conversation at index ${i} missing id or title`);
            if (!Array.isArray(conversation?.messages)) problems.push(`Conversation at index ${i} has invalid messages array`);
        });
    }
    return problems;
};

const previewOf = ({ username, conversations, tradeLog }: ExportedFile): ImportPreview => ({
    username,
    conversationCount: conversations?.length ?? 0,
    messageCount: (conversations ?? []).reduce((sum, c) => sum + c.messages.length, 0),
    tradeCount: tradeLog?.length ?? 0,
});

const toBackup = (file: ExportedFile, preview: ImportPreview): BackupMetadata & BackupContent => {
    // These two belong to the file and not to the profile.
    const { _backupExportedAt: exportedAt, _preferencesBackup: preferences, ...rest } = file;
    const profile = JSON.stringify(rest);
    return {
        id: `${IMPORTED_PREFIX}${safeName(file.username)}-${Date.now()}`,
        username: file.username,
        timestamp: typeof exportedAt === 'string' ? exportedAt : new Date().toISOString(),
        version: 1,
        sizeBytes: new Blob([profile]).size,
        conversationCount: preview.conversationCount,
        tradeCount: preview.tradeCount,
        profile,
        preferences: preferences ? JSON.stringify(preferences) : '{}',
    };
};

/** Adds an exported file to the list of backups. No profile changes before the trader restores it. */
export const importBackupFromText = async (text: string): Promise<ImportOutcome> => {
    let file: unknown;
    try {
        file = JSON.parse(text);
    } catch {
        return { ok: false, error: 'That file is not valid JSON.' };
    }
    const errors = problemsOf(file);
    if (errors.length > 0) return { ok: false, errors };
    if (isNativePlatform()) {
        return { ok: false, error: 'Importing a backup file is available on desktop and web. On mobile, backups stay inside the app.' };
    }

    const exported = file as ExportedFile;
    const preview = previewOf(exported);
    const backup = toBackup(exported, preview);
    try {
        await backupStore().add(backup);
    } catch (error) {
        console.error('[BackupService] Failed to import backup:', error);
        return { ok: false, error: 'Could not store the imported backup.' };
    }
    const { profile: _profile, preferences: _preferences, ...metadata } = backup;
    const limitations = exported._preferencesBackup
        ? []
        : ['No provider settings/keys sidecar in this file — it predates sidecar exports.'];
    return { ok: true, preview, limitations, metadata };
};
