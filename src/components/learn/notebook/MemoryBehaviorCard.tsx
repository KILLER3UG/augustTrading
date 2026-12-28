import React from 'react';
import type { ProviderConfig } from '../../../types/provider';
import { FolderIcon } from '../../shared/Icons';
import { ToggleSwitch } from '../../shared/ToggleSwitch';

interface MemoryBehaviorCardProps {
    stats: { enabledCount: number; charCount: number };
    isGlobalMemoryEnabled?: boolean;
    setIsGlobalMemoryEnabled?: (enabled: boolean) => void;
    memoryConfig?: ProviderConfig | null;
}

/** The switch that decides whether the memory tools may read and write, with the notebook's size and its model below. */
export const MemoryBehaviorCard: React.FC<MemoryBehaviorCardProps> = ({ stats, isGlobalMemoryEnabled, setIsGlobalMemoryEnabled, memoryConfig }) => (
    <div className="shrink-0 mb-8 rounded-bubble border border-hairline bg-surface-panel/60 p-4" data-testid="memory-behavior-card">
        <div className="flex items-center justify-between gap-6">
            <div className="flex items-center gap-3 min-w-0">
                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-control bg-zinc-800 text-zinc-300">
                    <FolderIcon className="h-4 w-4" aria-hidden="true" />
                </span>
                <div className="min-w-0">
                    <div className="text-ui-sm font-medium text-zinc-100">Global memory</div>
                    <p className="mt-1 text-ui-sm leading-relaxed text-zinc-500">
                        When enabled, the seat reads and updates your preferences, habits and long-term
                        context across surfaces. When disabled, the memory tools are refused — nothing is
                        read or saved.
                    </p>
                </div>
            </div>
            {setIsGlobalMemoryEnabled && (
                <ToggleSwitch
                    checked={!!isGlobalMemoryEnabled}
                    onChange={() => setIsGlobalMemoryEnabled(!isGlobalMemoryEnabled)}
                    label="Toggle Global Memory"
                />
            )}
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-hairline pt-2.5">
            <span className="text-ui-dense text-zinc-500">{stats.enabledCount} enabled · {stats.charCount.toLocaleString()} chars</span>
            {memoryConfig && (
                <span className="text-ui-dense text-zinc-500">Managed by {memoryConfig.selectedModel || memoryConfig.name || 'memory model'}</span>
            )}
        </div>
    </div>
);
