import React from 'react';
import { PanelRightOpen } from '../../shared/Icons';

/** The collapsed chat panel: a thin column with a button to open it. The panel stays mounted, hidden behind it. */
export const ChartAiDockRail: React.FC<{
    onExpand: () => void;
    live: boolean;
}> = ({ onExpand, live }) => (
    <div
        className="flex h-10 w-full shrink-0 flex-row items-center gap-3 border-l border-hairline bg-surface-panel/40 px-3 lg:h-full lg:w-10 lg:flex-col lg:py-3"
        data-testid="trade-chat-rail"
    >
        <button
            type="button"
            onClick={onExpand}
            title="Expand Chart AI"
            aria-label="Expand Chart AI"
            className="rounded-control p-1.5 text-zinc-400 hover:bg-white/[0.06] hover:text-zinc-100"
        >
            <PanelRightOpen className="h-4 w-4" aria-hidden="true" />
        </button>
        <span className="select-none text-ui-xs font-bold text-zinc-500 lg:[writing-mode:vertical-rl]">Chart AI</span>
        <span className={`h-2 w-2 rounded-full ${live ? 'bg-zinc-300' : 'bg-zinc-600'}`} />
    </div>
);
