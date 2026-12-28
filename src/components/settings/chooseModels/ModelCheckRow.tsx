import type { FC, ReactNode } from 'react';
import type { ModelCatalogEntry } from '../../../types/provider';
import { fmtCompactCount } from '../../../utils/formatters';
import { DONE } from '../../../utils/runStatus';
import { Check } from '../../shared/Icons';

const Chip: FC<{ look: string; children: ReactNode }> = ({ look, children }) => (
    <span className={`rounded-control border border-hairline bg-surface-panel px-1.5 py-0.5 font-figure text-ui-2xs ${look}`}>{children}</span>
);

interface ModelCheckRowProps {
    item: ModelCatalogEntry;
    checked: boolean;
    onToggle: () => void;
}

const ModelCheckRow: FC<ModelCheckRowProps> = ({ item, checked, onToggle }) => {
    const contextSize = fmtCompactCount(item.contextWindow);
    return (
        <button
            type="button"
            role="checkbox"
            aria-checked={checked}
            data-testid={`choose-model-item-${item.id}`}
            onClick={onToggle}
            className={`flex min-h-[36px] w-full items-center gap-2.5 rounded-control px-2.5 py-1.5 text-left transition-colors ${
                checked
                    ? 'bg-white/[0.06] text-zinc-100'
                    : 'text-zinc-300 hover:bg-white/[0.04]'
            }`}
        >
            <span
                aria-hidden="true"
                className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-badge border transition-colors ${
                    checked
                        ? 'border-zinc-200 bg-zinc-100 text-zinc-950'
                        : 'border-zinc-700 bg-surface-page text-transparent'
                }`}
            >
                <Check className="h-3 w-3" />
            </span>
            <span className="min-w-0 flex-1">
                <span className="block truncate text-ui-dense font-medium text-zinc-100">
                    {item.displayName || item.id}
                </span>
                {item.displayName && item.displayName !== item.id && (
                    <span className="block truncate font-figure text-ui-2xs text-zinc-500">
                        {item.id}
                    </span>
                )}
            </span>
            <span className="flex shrink-0 items-center gap-1">
                {contextSize && <Chip look="tabular-nums text-zinc-400">{contextSize}</Chip>}
                {item.inputTypes?.image && <Chip look="text-zinc-300">Img</Chip>}
                {item.supportsTools && <Chip look="text-zinc-400">Tools</Chip>}
                {item.isFree && <Chip look={DONE.text}>Free</Chip>}
            </span>
        </button>
    );
};

export default ModelCheckRow;
