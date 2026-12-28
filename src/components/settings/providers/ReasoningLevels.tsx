import React from 'react';
import { DEFAULT_REASONING_LEVELS } from '../../../services/providers/modelCatalogCore';
import type { ModelCatalogEntry, ModelReasoningLevel } from '../../../types/provider';
import { TONE } from '../../../utils/runStatus';
import { CloseIcon, PlusIcon } from '../../shared/Icons';
import ToggleSwitch from '../../shared/ToggleSwitch';
import { inputCls } from './fields';

/** The thinking steps that the chat offers for a model, and the value that each sends to the provider. */
export const ReasoningLevels: React.FC<{
    entry: ModelCatalogEntry;
    onChange: (patch: Partial<ModelCatalogEntry>) => void;
}> = ({ entry, onChange }) => {
    const levels = entry.reasoningLevels ?? [];
    const enabled = entry.reasoningEnabled === true;
    const setLevels = (reasoningLevels: ModelReasoningLevel[]): void => onChange({ reasoningLevels });
    const patchLevel = (idx: number, patch: Partial<ModelReasoningLevel>): void =>
        setLevels(levels.map((level, i) => (i === idx ? { ...level, ...patch } : level)));
    return (
        <div className="space-y-2 border-t border-hairline pt-2.5">
            <div className="flex items-center justify-between gap-2">
                <div>
                    <p className="text-ui-dense font-medium text-zinc-200">Reasoning levels</p>
                    <p className="text-ui-2xs text-zinc-500">
                        Map composer effort tiers to exact wire API values.
                    </p>
                </div>
                <ToggleSwitch
                    checked={enabled}
                    onChange={() => onChange({
                        reasoningEnabled: !enabled,
                        reasoningLevels: !enabled && levels.length === 0 ? [...DEFAULT_REASONING_LEVELS] : entry.reasoningLevels,
                    })}
                    label={`Enable reasoning levels for ${entry.id}`}
                    testId="override-reasoning-toggle"
                />
            </div>

            {enabled && (
                <div className="space-y-1.5 pt-1">
                    {levels.map((level, idx) => (
                        <div key={idx} className="flex items-center gap-2">
                            <input
                                value={level.level}
                                onChange={e => patchLevel(idx, { level: e.target.value })}
                                placeholder="Level (e.g. high)"
                                aria-label={`Reasoning level key ${idx + 1}`}
                                className={inputCls}
                            />
                            <span className="text-zinc-600" aria-hidden="true">→</span>
                            <input
                                value={level.apiValue}
                                onChange={e => patchLevel(idx, { apiValue: e.target.value })}
                                placeholder="API value (e.g. high)"
                                aria-label={`Reasoning API value ${idx + 1}`}
                                className={inputCls}
                            />
                            <button
                                type="button"
                                onClick={() => setLevels(levels.filter((_, i) => i !== idx))}
                                aria-label={`Remove reasoning level ${level.level || idx + 1}`}
                                className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-control text-zinc-500 transition-colors ${TONE.negative.hoverSurface} ${TONE.negative.hoverText}`}
                            >
                                <CloseIcon className="h-3.5 w-3.5" aria-hidden="true" />
                            </button>
                        </div>
                    ))}
                    <button
                        type="button"
                        data-testid="override-add-level-btn"
                        onClick={() => setLevels([...levels, { level: 'max', apiValue: 'high' }])}
                        className="flex h-7 items-center gap-1 rounded-control border border-hairline bg-surface-panel px-2.5 text-ui-2xs font-medium text-zinc-300 transition-colors hover:bg-zinc-800 hover:text-zinc-100"
                    >
                        <PlusIcon className="h-3 w-3" aria-hidden="true" />
                        Add level
                    </button>
                </div>
            )}
        </div>
    );
};
