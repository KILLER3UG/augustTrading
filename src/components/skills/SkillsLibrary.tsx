// The skills page: the skills, the trade plans made from them, and the tools waiting for approval. The skill list
// scrolls by itself, so it needs a fixed height, or it would shrink to its heading.
import React from 'react';
import ToolForgeManager from '../settings/ToolForgeManager';
import StrategyPlans from '../settings/StrategyPlans';
import StatusPill from '../ui/StatusPill';

const SkillsLibrary: React.FC<{ studio?: React.ReactNode }> = ({ studio }) => {
    return (
        <div className="h-full min-h-0 animate-fade-in flex flex-col px-4 pb-4 gap-6">
            <div className="flex min-h-[60vh] flex-1 flex-col overflow-hidden rounded-bubble border border-hairline bg-surface-panel">
                {studio}
            </div>
            <div className="border-t border-hairline pt-4">
                <div className="flex items-center gap-2">
                    <h3 className="text-ui-sm text-zinc-500">Trade plans</h3>
                    {/* The label says what is listed, drafts and ended plans too. Only active ones reach the model. */}
                    <StatusPill tone="neutral">Draft · Active · Retired</StatusPill>
                </div>
                <p className="mt-1 text-ui-dense text-zinc-500">
                    Named strategies August proposed. Only an ACTIVE plan is shown during analysis —
                    a draft is an unapproved proposal and August does not apply it until you activate it.
                </p>
                <div className="mt-3">
                    <StrategyPlans />
                </div>
            </div>
            <div className="border-t border-hairline pt-4">
                <div className="flex items-center gap-2">
                    <h3 className="text-ui-sm text-zinc-500">Forged tools</h3>
                    <StatusPill tone="neutral">Candidates · Confirmed · Retired</StatusPill>
                </div>
                <p className="mt-1 text-ui-dense text-zinc-500">
                    Desk tools the model wrote. A candidate waits for your decision; a
                    confirmed one stays listed with its usage; a retired one is kept for
                    its history.
                </p>
                <div className="mt-3">
                    <ToolForgeManager />
                </div>
            </div>
        </div>
    );
};

export default SkillsLibrary;
