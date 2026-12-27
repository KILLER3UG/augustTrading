/**
 * The model's checklist for the answer it is writing (`update_plan`). It is not saved, and it goes away when the answer ends.
 */
import React, { useCallback, useEffect, useSyncExternalStore } from 'react';
import { Check, ChevronDown, ListChecks } from '../shared/Icons';
import * as chatStore from '../../services/trade/chatStore';
import {
    clearTurnPlan, getTurnPlanForKeys, resolveTurnPlanKeys, subscribeTurnPlanKey,
} from '../../services/trade/turnPlan';

/** As one string, so the pill renders again only when the keys change. */
const planKeysSnapshot = (sessionId: string | null): string =>
    resolveTurnPlanKeys(sessionId, chatStore.getSnapshot().sessions).join('\u0000');

/** Followed live, because a chat can get its conversation while an answer is written. */
const usePlanKeys = (sessionId: string | null): string[] => {
    const getKeys = useCallback(() => planKeysSnapshot(sessionId), [sessionId]);
    const joined = useSyncExternalStore(chatStore.subscribe, getKeys, getKeys);
    return React.useMemo(() => (joined ? joined.split('\u0000') : []), [joined]);
};

interface TurnPlanPillProps {
    sessionId: string | null;
}

const TurnPlanPill: React.FC<TurnPlanPillProps> = ({ sessionId }) => {
    const key = sessionId ?? '';
    const planKeys = usePlanKeys(sessionId);
    // Only this chat's keys, so that two chats at work do not redraw each other.
    const subscribe = useCallback((onStoreChange: () => void) => {
        const offs = planKeys.map(planKey => subscribeTurnPlanKey(planKey, onStoreChange));
        return () => { for (const off of offs) off(); };
    }, [planKeys]);
    const getSnapshot = useCallback(() => getTurnPlanForKeys(planKeys), [planKeys]);
    const getServerSnapshot = useCallback((): null => null, []);
    const plan = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
    const [open, setOpen] = React.useState(false);

    useEffect(() => { setOpen(false); }, [key]);
    useEffect(() => {
        if (!open) return;
        const onKey = (e: KeyboardEvent): void => {
            if (e.key === 'Escape') setOpen(false);
        };
        window.addEventListener('keydown', onKey);
        return () => { window.removeEventListener('keydown', onKey); };
    }, [open]);

    if (!plan || plan.steps.length === 0) return null;
    const completed = plan.steps.filter(s => s.status === 'completed').length;
    const total = plan.steps.length;

    return (
        <div className="relative mb-1.5 flex w-full justify-start" data-testid="turn-plan-pill-wrap">
            <button
                type="button"
                aria-label={`Progress ${completed}/${total}`}
                aria-expanded={open}
                data-testid="turn-plan-progress-bar"
                title="Turn progress"
                onClick={() => setOpen(o => !o)}
                className="inline-flex items-center gap-2 rounded-control border border-hairline bg-surface-panel/50 px-3 py-1.5 text-ui-xs text-zinc-300 transition-colors hover:border-line hover:bg-zinc-800 hover:text-zinc-100"
            >
                <ListChecks className="h-3.5 w-3.5 shrink-0 text-zinc-400" aria-hidden="true" />
                <span className="font-medium text-zinc-200">Progress</span>
                <span className="font-figure tabular-nums text-zinc-400">{completed}/{total}</span>
                <ChevronDown className={`h-3.5 w-3.5 shrink-0 text-zinc-500 transition-transform duration-150 ${open ? 'rotate-180' : ''}`} aria-hidden="true" />
            </button>
            {open && (
                <div
                    data-testid="turn-plan-progress-list"
                    role="list"
                    aria-label="Turn plan steps"
                    className="motion-popover-down absolute bottom-full left-0 right-0 z-shield mb-1.5 max-h-60 overflow-y-auto custom-scrollbar rounded-card border border-hairline bg-surface-panel p-2.5 shadow-elevated"
                >
                    <div className="mb-1.5 flex items-center justify-between border-b border-hairline px-1 pb-1.5">
                        <span className="flex items-center gap-2 text-ui-xs font-medium text-zinc-200">
                            <ListChecks className="h-3.5 w-3.5 text-zinc-400" aria-hidden="true" />
                            Progress <span className="font-figure tabular-nums text-zinc-400">{completed}/{total}</span>
                        </span>
                        <button
                            type="button"
                            onClick={() => setOpen(false)}
                            aria-label="Collapse progress checklist"
                            className="inline-flex h-6 min-w-6 items-center justify-center rounded-control text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200"
                        >
                            <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                    </div>
                    <div className="space-y-0.5">
                        {plan.steps.map(step => (
                            <div key={step.id} role="listitem" className="flex items-start gap-2.5 rounded-control px-1.5 py-1">
                                <span aria-hidden="true" className="mt-1 flex h-3.5 w-3.5 shrink-0 items-center justify-center">
                                    {step.status === 'completed' ? (
                                        <Check key="done" className="motion-settle h-3.5 w-3.5 text-zinc-400" />
                                    ) : step.status === 'in_progress' ? (
                                        <span key="active" className="motion-settle h-2 w-2 rounded-full bg-zinc-100" />
                                    ) : (
                                        <span key="pending" className="h-2.5 w-2.5 rounded-full border border-zinc-600" />
                                    )}
                                </span>
                                <span className={`min-w-0 flex-1 text-ui-caption leading-5 transition-colors duration-150 ${
                                    step.status === 'in_progress'
                                        ? 'motion-tool-shimmer font-medium'
                                        : step.status === 'completed'
                                            ? 'text-zinc-400'
                                            : 'text-zinc-500'
                                }`}>
                                    {step.label}
                                </span>
                            </div>
                        ))}
                    </div>
                </div>
            )}
        </div>
    );
};

/** Clears the checklist when the answer ends. */
export const useClearTurnPlanOnSettle = (sessionId: string | null, streaming: boolean): void => {
    const planKeys = usePlanKeys(sessionId);
    const wasStreaming = React.useRef(false);
    useEffect(() => {
        if (streaming) { wasStreaming.current = true; return; }
        if (wasStreaming.current) {
            wasStreaming.current = false;
            for (const k of planKeys) clearTurnPlan(k);
        }
    }, [streaming, planKeys]);
};

export default React.memo(TurnPlanPill);
