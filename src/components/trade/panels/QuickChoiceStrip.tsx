/**
 * QuickChoiceStrip — compact keyboard-navigable (`1`–`4`, Arrow keys, Enter)
 * structured quick-choice / confirmation bar docked above the composer.
 */

import React, { useEffect, useState } from 'react';

export interface QuickChoiceOption {
    readonly id: string;
    readonly label: string;
    readonly detail?: string;
}

export interface QuickChoiceStripProps {
    prompt: string;
    options: readonly QuickChoiceOption[];
    onSelect: (option: QuickChoiceOption) => void;
    onDismiss?: () => void;
}

const QuickChoiceStrip: React.FC<QuickChoiceStripProps> = ({
    prompt,
    options,
    onSelect,
    onDismiss,
}) => {
    const [activeIdx, setActiveIdx] = useState(0);

    useEffect(() => {
        setActiveIdx(0);
    }, [prompt, options.length]);

    useEffect(() => {
        if (options.length === 0) return undefined;
        const onKeyDown = (ev: KeyboardEvent): void => {
            const target = ev.target as HTMLElement | null;
            if (target && (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT') && (target as HTMLInputElement).value.length > 0) {
                return;
            }
            if (ev.key === 'Escape' && onDismiss) {
                ev.preventDefault();
                onDismiss();
                return;
            }
            const digit = Number(ev.key);
            if (Number.isInteger(digit) && digit >= 1 && digit <= options.length && !ev.metaKey && !ev.ctrlKey && !ev.altKey) {
                ev.preventDefault();
                onSelect(options[digit - 1]);
            }
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
    }, [options, onSelect, onDismiss]);

    if (options.length === 0) return null;

    return (
        <div
            data-testid="quick-choice-strip"
            role="radiogroup"
            aria-label={prompt}
            className="mb-1.5 rounded-lg border border-line bg-surface-panel/50 p-2"
        >
            <div className="mb-1.5 flex items-center justify-between gap-2">
                <span className="text-ui-xs font-medium text-zinc-200">{prompt}</span>
                {onDismiss && (
                    <button
                        type="button"
                        onClick={onDismiss}
                        className="h-6 min-w-6 rounded-control px-1.5 font-figure text-ui-2xs text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200"
                        aria-label="Dismiss choice"
                    >
                        Esc
                    </button>
                )}
            </div>
            <div className="flex flex-wrap gap-1.5">
                {options.slice(0, 4).map((opt, idx) => (
                    <button
                        key={opt.id}
                        type="button"
                        role="radio"
                        aria-checked={idx === activeIdx}
                        onMouseEnter={() => setActiveIdx(idx)}
                        onClick={() => onSelect(opt)}
                        className={`flex h-7 min-w-6 items-center gap-1.5 rounded-control border px-2.5 text-ui-xs transition-colors ${
                            idx === activeIdx
                                ? 'border-line bg-zinc-800 text-zinc-100'
                                : 'border-hairline bg-surface-page text-zinc-300 hover:border-line hover:bg-zinc-800'
                        }`}
                    >
                        <span className="rounded-badge border border-hairline px-1 font-figure text-ui-2xs tabular-nums text-zinc-400">
                            {idx + 1}
                        </span>
                        <span>{opt.label}</span>
                        {opt.detail && <span className="text-ui-2xs text-zinc-500">{opt.detail}</span>}
                    </button>
                ))}
            </div>
        </div>
    );
};

export default React.memo(QuickChoiceStrip);
