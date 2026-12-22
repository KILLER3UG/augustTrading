/**
 * ComposerQueueTray — slim monochrome tray above the composer displaying:
 *  1. Queued / Steered prompts (click to edit, Promote to Steer / Move to Queue, reorder, remove + Undo)
 *  2. Send-Failed Outbox recovery rows (Retry or Restore to composer)
 *  3. Staged Turn Revert banner (Undo rewind)
 */

import React from 'react';
import type { ComposerQueueItem, OutboxFailedItem, QueueDelivery } from '../../../utils/composerQueueCore';
import type { StagedTurnRevert } from '../../../services/trade/turnRevertStore';

export interface ComposerQueueTrayProps {
    items: readonly ComposerQueueItem[];
    lastRemoved?: ComposerQueueItem | null;
    failedOutbox?: readonly OutboxFailedItem[];
    stagedRevert?: StagedTurnRevert | null;
    onEditItem?: (item: ComposerQueueItem) => void;
    onChangeDelivery?: (id: string, next: QueueDelivery) => void;
    onReorder?: (id: string, delta: -1 | 1) => void;
    onRemove?: (id: string) => void;
    onUndoRemove?: () => void;
    onRetryFailed?: (item: OutboxFailedItem) => void;
    onRestoreFailed?: (item: OutboxFailedItem) => void;
    onDismissFailed?: (id: string) => void;
    onUndoRevert?: () => void;
}

const ComposerQueueTray: React.FC<ComposerQueueTrayProps> = ({
    items,
    lastRemoved = null,
    failedOutbox = [],
    stagedRevert = null,
    onEditItem,
    onChangeDelivery,
    onReorder,
    onRemove,
    onUndoRemove,
    onRetryFailed,
    onRestoreFailed,
    onDismissFailed,
    onUndoRevert,
}) => {
    if (items.length === 0 && !lastRemoved && failedOutbox.length === 0 && !stagedRevert) {
        return null;
    }

    return (
        <div className="mb-1.5 space-y-1" data-testid="composer-queue-tray">
            {stagedRevert && (
                <div
                    data-testid="staged-revert-banner"
                    className="flex items-center justify-between gap-2 rounded-control border border-line bg-surface-panel/50 px-2.5 py-1.5 text-ui-xs text-zinc-300"
                >
                    <span className="min-w-0 truncate">
                        Rewound to earlier prompt — edit below and send to branch, or undo.
                    </span>
                    <button
                        type="button"
                        onClick={() => onUndoRevert?.()}
                        data-testid="undo-staged-revert"
                        className="h-6 min-w-6 shrink-0 rounded-control border border-hairline bg-zinc-800 px-2 font-figure text-ui-2xs text-zinc-100 transition-colors hover:border-line"
                    >
                        Undo rewind
                    </button>
                </div>
            )}

            {failedOutbox.map(item => (
                <div
                    key={item.id}
                    data-testid="outbox-failed-row"
                    className="flex items-center gap-2 rounded-control border border-line bg-surface-panel/50 px-2.5 py-1.5 text-ui-xs text-zinc-300"
                >
                    <span className="shrink-0 rounded-badge border border-hairline bg-zinc-800 px-1.5 py-0.5 font-figure text-ui-2xs text-zinc-200">
                        Not sent
                    </span>
                    <span className="min-w-0 flex-1 truncate text-zinc-300" title={`${item.reason}: ${item.text}`}>
                        {item.text}
                    </span>
                    <div className="flex shrink-0 items-center gap-1">
                        {onRetryFailed && (
                            <button
                                type="button"
                                onClick={() => onRetryFailed(item)}
                                className="h-6 min-w-6 rounded-control bg-zinc-800 px-2 font-figure text-ui-2xs text-zinc-100 transition-colors hover:bg-zinc-700"
                            >
                                Retry
                            </button>
                        )}
                        {onRestoreFailed && (
                            <button
                                type="button"
                                onClick={() => onRestoreFailed(item)}
                                className="h-6 min-w-6 rounded-control px-2 font-figure text-ui-2xs text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-100"
                            >
                                Edit
                            </button>
                        )}
                        {onDismissFailed && (
                            <button
                                type="button"
                                onClick={() => onDismissFailed(item.id)}
                                aria-label="Dismiss failed message"
                                className="h-6 min-w-6 rounded-control px-1.5 font-figure text-ui-2xs text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200"
                            >
                                ×
                            </button>
                        )}
                    </div>
                </div>
            ))}

            {items.length > 0 && (
                <div className="rounded-lg border border-hairline bg-surface-panel/50 p-1">
                    {items.map((item, idx) => (
                        <div
                            key={item.id}
                            data-testid={`queue-tray-row-${item.delivery}`}
                            className="flex items-center gap-1.5 rounded-control px-2 py-1 text-ui-xs text-zinc-300 transition-colors hover:bg-zinc-800/60"
                        >
                            <span className="shrink-0 rounded-badge border border-hairline bg-zinc-800 px-1.5 py-0.5 font-figure text-ui-2xs first-letter:uppercase text-zinc-300">
                                {item.delivery === 'steer' ? 'Steer' : 'Queued'}
                            </span>
                            <button
                                type="button"
                                onClick={() => onEditItem?.(item)}
                                title="Click to edit in composer"
                                className="min-w-0 flex-1 truncate text-left text-zinc-200 hover:text-zinc-100"
                            >
                                {item.text}
                            </button>
                            <div className="flex shrink-0 items-center gap-0.5">
                                {onChangeDelivery && (
                                    <button
                                        type="button"
                                        onClick={() => onChangeDelivery(item.id, item.delivery === 'steer' ? 'queue' : 'steer')}
                                        title={item.delivery === 'steer' ? 'Move to queue' : 'Promote to steer'}
                                        className="h-6 min-w-6 rounded-control px-1.5 font-figure text-ui-2xs text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-100"
                                    >
                                        {item.delivery === 'steer' ? 'Queue' : 'Steer'}
                                    </button>
                                )}
                                {onReorder && items.length > 1 && idx > 0 && (
                                    <button
                                        type="button"
                                        onClick={() => onReorder(item.id, -1)}
                                        aria-label="Move queued prompt up"
                                        className="h-6 min-w-6 rounded-control px-1 font-figure text-ui-2xs text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-100"
                                    >
                                        ↑
                                    </button>
                                )}
                                {onRemove && (
                                    <button
                                        type="button"
                                        onClick={() => onRemove(item.id)}
                                        aria-label="Remove queued prompt"
                                        className="h-6 min-w-6 rounded-control px-1.5 font-figure text-ui-2xs text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-100"
                                    >
                                        ×
                                    </button>
                                )}
                            </div>
                        </div>
                    ))}
                </div>
            )}

            {lastRemoved && onUndoRemove && (
                <div className="flex items-center justify-between gap-2 rounded-control border border-hairline bg-surface-panel/50 px-2.5 py-1 text-ui-2xs text-zinc-400">
                    <span className="truncate">Removed queued prompt</span>
                    <button
                        type="button"
                        onClick={onUndoRemove}
                        className="h-6 min-w-6 shrink-0 rounded-control px-2 font-figure text-zinc-200 transition-colors hover:bg-zinc-800"
                    >
                        Undo
                    </button>
                </div>
            )}
        </div>
    );
};

export default React.memo(ComposerQueueTray);
