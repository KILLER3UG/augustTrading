import React, { useRef } from 'react';
import { toneClass, TONE } from '../../utils/runStatus';
import { useConfirmDialog } from '../shared/ConfirmDialog';
import { LoadingIcon, PlusIcon } from '../shared/Icons';
import BackupRow from './backups/BackupRow';
import { useBackups, type BackupStatus } from './backups/useBackups';

interface BackupManagerProps {
    /** Active user whose backups are listed. */
    username: string;
    /** Called after a successful restore so the app reloads the restored profile. */
    onProfileRestored: (username: string) => void;
}

const STATUS_LOOK: Record<BackupStatus['kind'], string> = {
    success: 'bg-zinc-500/10 border-zinc-500/20 text-zinc-300',
    warn: 'bg-zinc-500/10 border-zinc-500/20 text-zinc-400',
    error: `${toneClass('negative', 'surface')} ${TONE.negative.softBorder} ${toneClass('negative')}`,
};

/** The backups that BackupService makes every 30 minutes: make one now, export, restore, delete. */
export const BackupManager: React.FC<BackupManagerProps> = ({ username, onProfileRestored }) => {
    const { confirm, ConfirmDialogComponent } = useConfirmDialog();
    const fileInputRef = useRef<HTMLInputElement | null>(null);
    const {
        backups, isLoading, isCreating, isImporting, busyId, exportingAs, status,
        create, importFile, exportFile, restore, remove, exportMessages,
    } = useBackups({ username, confirm, onProfileRestored });

    return (
        <>
            <div className="space-y-4">
                <div className="flex items-center justify-between">
                    <div>
                        <h4 className="text-ui-base font-bold text-white">Backups</h4>
                        <p className="text-ui-sm text-zinc-500 mt-0.5">
                            Auto-backups run every 30 minutes — stored per profile, newest 5 kept.
                        </p>
                    </div>
                    <div className="flex items-center gap-2">
                        <button
                            onClick={() => fileInputRef.current?.click()}
                            disabled={isImporting}
                            data-testid="backup-import-button"
                            className="px-3 py-2 rounded-control border border-hairline text-zinc-200 hover:bg-zinc-800 text-ui-sm font-bold transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                        >
                            {isImporting ? 'Reading…' : 'Import from file'}
                        </button>
                        <input
                            ref={fileInputRef}
                            type="file"
                            accept="application/json,.json"
                            data-testid="backup-import-input"
                            className="hidden"
                            onChange={e => {
                                const input = e.target;
                                const file = input.files?.[0];
                                if (file) void importFile(file).finally(() => { input.value = ''; });
                            }}
                        />
                        <button
                            onClick={create}
                            disabled={isCreating}
                            className="flex items-center gap-2 px-3 py-2 rounded-control bg-accent hover:bg-zinc-300 text-accent-ink text-ui-sm font-bold transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                        >
                            {isCreating ? <LoadingIcon className="w-4 h-4" aria-hidden="true" /> : <PlusIcon className="w-4 h-4" aria-hidden="true" />}
                            {isCreating ? 'Backing up…' : 'Back up now'}
                        </button>
                    </div>
                </div>

                <div className="flex items-center justify-between gap-3">
                    <div>
                        <h4 className="text-ui-base font-bold text-white">Export conversations</h4>
                        <p className="text-ui-sm text-zinc-500 mt-0.5">
                            Every stored message, with its reasoning, tool trail, plan and cost.
                        </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                        <button
                            onClick={() => exportMessages('md')}
                            disabled={!!exportingAs}
                            data-testid="export-messages-md"
                            className="px-3 py-2 rounded-control border border-hairline text-zinc-200 hover:bg-zinc-800 text-ui-sm font-bold transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                        >
                            {exportingAs === 'md' ? 'Writing…' : 'Markdown'}
                        </button>
                        <button
                            onClick={() => exportMessages('csv')}
                            disabled={!!exportingAs}
                            data-testid="export-messages-csv"
                            className="px-3 py-2 rounded-control border border-hairline text-zinc-200 hover:bg-zinc-800 text-ui-sm font-bold transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                        >
                            {exportingAs === 'csv' ? 'Writing…' : 'CSV'}
                        </button>
                    </div>
                </div>

                {status && (
                    <div
                        data-testid="backup-status"
                        className={`text-ui-sm px-3 py-2 rounded-control border ${STATUS_LOOK[status.kind]}`}
                    >
                        {status.text}
                    </div>
                )}

                {isLoading ? (
                    <div className="flex items-center gap-2 py-4 text-zinc-500 text-ui-sm">
                        <LoadingIcon className="w-4 h-4" aria-hidden="true" />
                        Loading backups…
                    </div>
                ) : backups.length === 0 ? (
                    <div className="py-4 text-center">
                        <p className="text-ui-base text-zinc-500">No backups yet</p>
                        <p className="text-ui-sm text-zinc-600 mt-1">The next auto-backup (or "Back up now") will appear here.</p>
                    </div>
                ) : (
                    <div className="divide-y divide-hairline border border-hairline rounded-bubble overflow-hidden">
                        {backups.map(backup => (
                        <BackupRow
                            key={backup.id}
                            backup={backup}
                            isBusy={busyId === backup.id}
                            onExport={() => exportFile(backup)}
                            onRestore={() => restore(backup)}
                            onDelete={() => remove(backup)}
                        />
                    ))}
                    </div>
                )}
            </div>
            {ConfirmDialogComponent}
        </>
    );
};

export default BackupManager;
