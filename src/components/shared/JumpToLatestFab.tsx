/**
 * The round button that goes back to the newest message, for chat and dock. While an answer is running it shows a
 * turning ring, without a percentage, because nobody knows how much is left. When the trader has scrolled up, it shows
 * an arrow.
 */
import React from 'react';
import { ArrowDownIcon } from './Icons';

interface JumpToLatestFabProps {
    /** Shown while an answer is running or the trader has scrolled up. */
    visible: boolean;
    /** A turn is in flight — the control shows the indeterminate ring. */
    running?: boolean;
    /** Return the trader to the newest row. */
    onJump: () => void;
    /** The name for screen readers. By default it says which of the two it is. */
    label?: string;
}

/** From this distance on, the chat stops following the newest message. */
export const JUMP_AWAY_PX = 240;

const JumpToLatestFab: React.FC<JumpToLatestFabProps> = ({ visible, running, onJump, label }) => {
    if (!visible) return null;
    const name = label ?? (running ? 'Working — jump to the latest' : 'Jump to the latest');
    return (
        // In the free strip below the text, so that it never covers a line.
        <button
            type="button"
            data-testid="jump-to-latest"
            data-state={running ? 'running' : 'idle'}
            onClick={onJump}
            aria-label={name}
            title={name}
            className="absolute bottom-1 left-1/2 z-10 flex h-8 w-8 -translate-x-1/2 items-center justify-center rounded-full border border-white/[0.12] bg-surface-panel text-zinc-300 shadow-elevated transition-colors duration-[120ms] ease-[var(--ease-snappy)] hover:border-white/[0.22] hover:bg-zinc-800 hover:text-zinc-100"
        >
            {running ? (
                // The turning ring
                <svg viewBox="0 0 24 24" className="h-4 w-4 animate-spin text-zinc-400" aria-hidden="true">
                    <circle
                        cx="12" cy="12" r="9"
                        fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"
                        strokeDasharray="42 15"
                    />
                </svg>
            ) : (
                <ArrowDownIcon className="h-4 w-4" aria-hidden="true" />
            )}
        </button>
    );
};

export default JumpToLatestFab;
