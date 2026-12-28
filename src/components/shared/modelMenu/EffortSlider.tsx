import React from 'react';
import {
    EFFORT_CHOICES,
    effortAtIndex,
    effortChoiceOf,
    effortIndexOf,
    effortShortcutHint,
    type EffortChoice,
} from '../effortScale';

const LAST = EFFORT_CHOICES.length - 1;

interface EffortSliderProps {
    effort: EffortChoice;
    onChange?: (effort: EffortChoice) => void;
    /** Closes the menu. */
    onClose: () => void;
}

/** The thinking effort, in six steps. The arrow keys, Home and End work. */
export const EffortSlider: React.FC<EffortSliderProps> = ({ effort, onChange, onClose }) => {
    // Only the text. ModelChip registers the shortcut, because this menu exists only while it is open.
    const shortcutHint = effortShortcutHint(
        typeof navigator === 'undefined' ? '' : `${navigator.userAgent} ${navigator.platform ?? ''}`,
    );
    const index = effortIndexOf(effort);
    const percent = (index / LAST) * 100;
    const step = (delta: number): void => onChange?.(effortAtIndex(index + delta));

    return (
        <div className="shrink-0 border-t border-hairline px-3 pb-3 pt-2" data-testid="model-menu-effort">
            <div className="mb-2 flex items-center justify-between gap-2">
                <span className="flex items-baseline gap-1.5">
                    <span className="text-ui-2xs font-bold text-zinc-600">Effort</span>
                    <span className="text-ui-dense font-medium text-zinc-100">{effortChoiceOf(effort).label}</span>
                </span>
                <kbd className="shrink-0 rounded-full border border-hairline bg-surface-panel/50 px-2 py-0.5 text-ui-2xs font-normal tracking-wide text-zinc-400">{shortcutHint}</kbd>
            </div>
            <div
                role="slider"
                tabIndex={0}
                aria-label={`Thinking effort (${shortcutHint})`}
                aria-valuemin={0}
                aria-valuemax={LAST}
                aria-valuenow={index}
                aria-valuetext={effortChoiceOf(effort).label}
                data-testid="effort-slider"
                onKeyDown={e => {
                    e.stopPropagation();
                    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') { e.preventDefault(); step(1); }
                    else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') { e.preventDefault(); step(-1); }
                    else if (e.key === 'Home') { e.preventDefault(); onChange?.(EFFORT_CHOICES[0].id); }
                    else if (e.key === 'End') { e.preventDefault(); onChange?.(EFFORT_CHOICES[LAST].id); }
                    else if (e.key === 'Escape') onClose();
                }}
                className="relative mx-2.5 h-6 rounded-control outline-none focus-visible:ring-2 focus-visible:ring-zinc-500"
            >
                <div className="pointer-events-none absolute inset-x-0 top-1/2 h-2.5 -translate-y-1/2 rounded-full bg-zinc-800">
                    <div className="h-full rounded-full bg-zinc-600" style={{ width: `${percent}%` }} />
                </div>
                {EFFORT_CHOICES.map((c, i) => (
                    <button key={c.id} type="button" tabIndex={-1}
                        aria-label={c.label} aria-pressed={index === i}
                        onClick={() => onChange?.(c.id)}
                        className="absolute top-1/2 flex h-5 w-5 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full focus:outline-none"
                        style={{ left: `${(i / LAST) * 100}%` }}>
                        <span className={`h-1.5 w-1.5 rounded-full ${i <= index ? 'bg-zinc-400' : 'bg-zinc-700'}`} aria-hidden="true" />
                    </button>
                ))}
                <div className="pointer-events-none absolute top-1/2 h-4 w-4 -translate-x-1/2 -translate-y-1/2 rounded-full bg-zinc-100 shadow-md ring-2 ring-zinc-900"
                    style={{ left: `${percent}%` }} aria-hidden="true" />
            </div>
        </div>
    );
};
