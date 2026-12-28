import { useCallback, useEffect, useState } from 'react';
import type { BackupMetadata } from '../../../services/infrastructure/BackupService';
import type { useConfirmDialog } from '../../shared/ConfirmDialog';
import { exportConversations, type MessageFormat } from './exportConversations';

export interface BackupStatus {
    kind: 'success' | 'warn' | 'error';
    text: string;
}

const success = (text: string): BackupStatus => ({ kind: 'success', text });
const warn = (text: string): BackupStatus => ({ kind: 'warn', text });
const failure = (text: string): BackupStatus => ({ kind: 'error', text });

// Loaded on use, so that it is not part of the startup file.
const backupService = () => import('../../../services/infrastructure/BackupService');

interface BackupsOptions {
    username: string;
    confirm: ReturnType<typeof useConfirmDialog>['confirm'];
    onProfileRestored: (username: string) => void;
}

/** The backups of a user and everything Settings can do with them. `status` says how the last action ended. */
export function useBackups({ username, confirm, onProfileRestored }: BackupsOptions) {
    const [backups, setBackups] = useState<BackupMetadata[]>([]);
    const [isLoading, setIsLoading] = useState(true);
    const [isCreating, setIsCreating] = useState(false);
    const [isImporting, setIsImporting] = useState(false);
    /** The backup with a running action. */
    const [busyId, setBusyId] = useState<string | null>(null);
    const [exportingAs, setExportingAs] = useState<MessageFormat | null>(null);
    const [status, setStatus] = useState<BackupStatus | null>(null);

    const refresh = useCallback(async (): Promise<void> => {
        setIsLoading(true);
        try {
            setBackups(await (await backupService()).getBackups(username));
        } catch (err) {
            console.warn('[useBackups] Failed to load backups:', err);
            setStatus(failure('Failed to load backups.'));
        } finally {
            setIsLoading(false);
        }
    }, [username]);

    useEffect(() => {
        setStatus(null);
        void refresh();
    }, [refresh]);

    /** Do it and show the status it returns, or `failed` when it throws. */
    const run = async (failed: string, action: () => Promise<BackupStatus>): Promise<void> => {
        setStatus(null);
        try {
            setStatus(await action());
        } catch (err) {
            console.error(`[useBackups] ${failed}`, err);
            setStatus(failure(failed));
        }
    };

    const runOn = async ({ id }: BackupMetadata, failed: string, action: () => Promise<BackupStatus>): Promise<void> => {
        setBusyId(id);
        await run(failed, action);
        setBusyId(null);
    };

    const create = async (): Promise<void> => {
        setIsCreating(true);
        await run('Backup failed.', async () => {
            const made = await (await backupService()).createBackup(username);
            if (!made) return failure('Backup failed — nothing was written.');
            void refresh();
            // A backup that misses something is not a success, so it names what is missing.
            return made.notices?.length
                ? warn(`Backup created, but LEFT OUT: ${made.notices.join(' · ')}`)
                : success(`Backup created (${new Date(made.timestamp).toLocaleString()}).`);
        });
        setIsCreating(false);
    };

    /** Adds a file to the list. It restores nothing; that is a separate button that asks first. */
    const importFile = async (file: File): Promise<void> => {
        setIsImporting(true);
        await run('Import failed.', async () => {
            const result = await (await backupService()).importBackupFromText(await file.text());
            if (!result.ok) {
                return failure(result.error
                    || `That file is not a backup this app can read: ${(result.errors || []).slice(0, 2).join('; ')}`);
            }
            void refresh();
            const { preview } = result;
            return success(`Imported ${preview?.tradeCount ?? 0} trades · ${preview?.conversationCount ?? 0} chats from "${preview?.username}". Nothing was overwritten yet — press Restore on it. ${result.limitations?.[0] || ''}`);
        });
        setIsImporting(false);
    };

    const exportFile = (backup: BackupMetadata): Promise<void> => runOn(backup, 'Export failed.', async () => {
        await (await backupService()).exportBackupToFile(backup.id);
        return success('Backup exported as a JSON file.');
    });

    const restore = async (backup: BackupMetadata): Promise<void> => {
        if (!await confirm({
            title: 'Restore Backup',
            message: `Restore the backup from ${new Date(backup.timestamp || '').toLocaleString()}?\n\nThis REPLACES the profile of "${backup.username}" with the backed-up snapshot. This cannot be undone.`,
            confirmLabel: 'Restore',
            destructive: true,
            holdToConfirm: true,
        })) return;
        await runOn(backup, 'Restore failed.', async () => {
            const result = await (await backupService()).restoreBackup(backup.id);
            if (!result.success) return failure(result.error || 'Restore failed.');
            onProfileRestored(result.username!);
            return result.skippedPreferenceKeys?.length
                ? failure(result.message || `Profile "${result.username}" restored with skipped keys.`)
                : success(`Profile "${result.username}" restored. Reloading…`);
        });
    };

    const remove = async (backup: BackupMetadata): Promise<void> => {
        if (!await confirm({ title: 'Delete Backup', message: 'Delete this backup permanently?', destructive: true, holdToConfirm: true })) return;
        await runOn(backup, 'Delete failed.', async () => {
            const isDeleted = await (await backupService()).deleteBackup(backup.id);
            void refresh();
            return isDeleted ? success('Backup deleted.') : failure('Delete failed.');
        });
    };

    const exportMessages = async (format: MessageFormat): Promise<void> => {
        setExportingAs(format);
        await run('Export failed — nothing was written.', async () => {
            const made = await exportConversations(username, format);
            if (!made) return warn('No stored messages to export for this profile.');
            return success(`Exported ${made.messages} message${made.messages === 1 ? '' : 's'} across ${made.chats} chat${made.chats === 1 ? '' : 's'} as ${format === 'md' ? 'Markdown' : 'CSV'}.`);
        });
        setExportingAs(null);
    };

    return {
        backups, isLoading, isCreating, isImporting, busyId, exportingAs, status,
        create, importFile, exportFile, restore, remove, exportMessages,
    };
}
