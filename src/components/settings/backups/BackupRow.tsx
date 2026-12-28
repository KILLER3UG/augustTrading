import type { FC } from 'react';
import type { BackupMetadata } from '../../../services/infrastructure/BackupService';
import { fmtBytes } from '../../../utils/formatters';
import { TONE } from '../../../utils/runStatus';
import { ExportIcon, RefreshIcon, TrashIcon } from '../../shared/Icons';

interface BackupRowProps {
    backup: BackupMetadata;
    /** While one action on this backup runs. */
    isBusy: boolean;
    onExport: () => void;
    onRestore: () => void;
    onDelete: () => void;
}

const BackupRow: FC<BackupRowProps> = ({ backup, isBusy, onExport, onRestore, onDelete }) => (
    <div className="flex items-center gap-3 px-4 py-3 bg-surface-panel/60 hover:bg-surface-panel transition-colors">
        <div className="min-w-0 flex-1">
            <p className="text-ui-sm font-medium text-zinc-200">
                {new Date(backup.timestamp).toLocaleString()}
            </p>
            <p className="text-ui-xs text-zinc-500 mt-0.5">
                {backup.tradeCount} trades · {backup.conversationCount} chats · {fmtBytes(backup.sizeBytes)}
            </p>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
            <button
                onClick={onExport}
                disabled={isBusy}
                className="p-2 rounded-control hover:bg-zinc-800 text-zinc-400 hover:text-zinc-100 transition-colors"
                aria-label="Export backup as JSON"
                title="Export"
            >
                <ExportIcon className="w-4 h-4" aria-hidden="true" />
            </button>
            <button
                onClick={onRestore}
                disabled={isBusy}
                className="p-2 rounded-control hover:bg-zinc-800 text-zinc-400 hover:text-zinc-200 transition-colors"
                aria-label="Restore this backup"
                title="Restore"
            >
                <RefreshIcon className="w-4 h-4" aria-hidden="true" />
            </button>
            <button
                onClick={onDelete}
                disabled={isBusy}
                className={`p-2 rounded-control hover:bg-zinc-800 text-zinc-400 ${TONE.negative.hoverText} transition-colors`}
                aria-label="Delete this backup"
                title="Delete"
            >
                <TrashIcon className="w-4 h-4" aria-hidden="true" />
            </button>
        </div>
    </div>
);

export default BackupRow;
