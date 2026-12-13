/**
 * AutonomyDrawer — the ONE control surface for the desk's background
 * autonomy: a header pill that names the mode (AUTO / PAUSED) and opens a
 * compact popover carrying the mode toggle, the optional background-seat
 * override, the budget readout, and the reversible activity feed with
 * one-click Undo (services/trade/autonomyLedger).
 *
 * Monochrome zinc chrome throughout (semantic emerald only for the LIVE dot),
 * `check:palette` compliant. Nothing here nags: the drawer opens on click,
 * closes on Escape/outside, and the desk works identically with it closed.
 */

import React, { useEffect, useState, useSyncExternalStore } from 'react';
import { useEscapeClose } from '../../../hooks/useEscapeClose';
import type { ProviderConfig } from '../../../types/provider';

import {
    canUndoAutonomyRecord,
    listAutonomyRecords,
    subscribeAutonomyLedger,
    undoAutonomyRecord,
    type AutonomyRecord,
} from '../../../services/trade/autonomyLedger';
import {
    getAutonomySnapshot,
    subscribeAutonomy,
    setAutonomyMode,
    MAX_BACKGROUND_CALLS_PER_HOUR,
} from '../../../services/trade/autonomySettings';
import { activeModelPair } from '../../../services/infrastructure/ActiveModelConfig';
import { listTriggers, removeTrigger, subscribeTriggers } from '../../../services/trade/triggerService';
import { describeTriggerCondition, type StandingTrigger } from '../../../services/trade/triggerCore';
import { cancelTask, readTasks, subscribeTasks, type BackgroundTask } from '../../../services/trade/backgroundTasks';
import { toneClass } from '../../../utils/runStatus';

const timeAgo = (at: number): string => {
    const s = Math.max(1, Math.floor((Date.now() - at) / 1000));
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m`;
    const h = Math.floor(m / 60);
    return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
};

const SUBSYSTEM_TAG: Record<AutonomyRecord['subsystem'], string> = {
    memory: 'MEMORY',
    skill: 'SKILL',
    chart: 'CHART',
    watch: 'WATCH',
    sentinel: 'SENTINEL',
    learning: 'LEARNING',
    agent: 'AGENT',
};

/** The trader's standing triggers and running hand-off tasks — what the desk
 *  is doing on their behalf right now, each removable in one tap. Renders
 *  nothing when nothing is armed. */
const StandingWork: React.FC = () => {
    const [items, setItems] = useState<{ triggers: StandingTrigger[]; tasks: BackgroundTask[] }>({ triggers: [], tasks: [] });
    useEffect(() => {
        const load = (): void => setItems({
            triggers: listTriggers(),
            tasks: readTasks().filter(t => t.status === 'running'),
        });
        load();
        const offA = subscribeTriggers(load);
        const offB = subscribeTasks(load);
        return () => { offA(); offB(); };
    }, []);
    if (items.triggers.length === 0 && items.tasks.length === 0) return null;
    const rowBtn = 'shrink-0 rounded-control border border-hairline px-1.5 py-0.5 text-ui-2xs text-zinc-400 transition-colors hover:bg-white/[0.06] hover:text-zinc-100';
    return (
        <div className="border-t border-hairline px-3 py-2" data-testid="autonomy-standing-work">
            <p className="mb-1.5 text-ui-2xs text-zinc-600">Standing work · yours to stop</p>
            <ul className="space-y-1.5">
                {items.triggers.map(t => (
                    <li key={t.id} className="flex items-start justify-between gap-2 rounded-control bg-zinc-950/60 px-2 py-1.5" data-testid="standing-trigger-row">
                        <div className="min-w-0 flex-1">
                            <p className="text-ui-2xs text-zinc-500"><span className="font-mono">WHENEVER</span> · fired {t.fires}×</p>
                            <p className="text-ui-dense leading-4 text-zinc-300">{describeTriggerCondition(t.condition)} → {t.instruction}</p>
                        </div>
                        <button type="button" className={rowBtn} data-testid={`standing-trigger-remove-${t.id}`} onClick={() => { removeTrigger(t.id); }}>
                            Remove
                        </button>
                    </li>
                ))}
                {items.tasks.map(t => (
                    <li key={t.id} className="flex items-start justify-between gap-2 rounded-control bg-zinc-950/60 px-2 py-1.5" data-testid="background-task-row">
                        <div className="min-w-0 flex-1">
                            <p className="text-ui-2xs text-zinc-500"><span className="font-mono">TASK</span> · {t.symbol} · {Math.max(0, Math.round((t.untilAt - Date.now()) / 60_000))}m left</p>
                            <p className="text-ui-dense leading-4 text-zinc-300">{t.title}</p>
                        </div>
                        <button type="button" className={rowBtn} data-testid={`background-task-cancel-${t.id}`} onClick={() => { cancelTask(t.id); }}>
                            Cancel
                        </button>
                    </li>
                ))}
            </ul>
        </div>
    );
};

export const AutonomyDrawer: React.FC<{
    providers: ProviderConfig[];
    open: boolean;
    onClose: () => void;
}> = ({ providers, open, onClose }) => {
    const snap = useSyncExternalStore(subscribeAutonomy, getAutonomySnapshot, getAutonomySnapshot);
    const [records, setRecords] = useState<AutonomyRecord[]>([]);
    const [undoingId, setUndoingId] = useState<string | null>(null);
    const [user] = useState(() => {
        try { return localStorage.getItem('last_active_user') || 'default'; } catch { return 'default'; }
    });

    useEffect(() => {
        if (!open) return;
        let alive = true;
        const load = (): void => { void listAutonomyRecords(user).then(r => { if (alive) setRecords(r); }); };
        load();
        const off = subscribeAutonomyLedger(load);
        return () => { alive = false; off(); };
    }, [open, user]);

    useEscapeClose(open, onClose);

    if (!open) return null;
    const activePair = activeModelPair();
    const [activePid, ...activeRest] = activePair ? activePair.split('::') : [''];
    const activeMid = activeRest.join('::');
    const activeProvider = (activePid ? providers.find(p => p.id === activePid && p.isEnabled) : undefined)
        ?? providers.find(p => p.isEnabled);
    const activeModelLabel = activeMid || activeProvider?.selectedModel || 'none configured';

    return (
        <>
            <div className="fixed inset-0 z-shield" aria-hidden onClick={onClose} />
            <div
                data-testid="autonomy-drawer"
                role="dialog"
                aria-label="Autonomy activity"
                className="motion-popover-down absolute right-0 top-9 z-shield w-80 overflow-hidden rounded-xl border border-white/[0.08] bg-zinc-900 shadow-elevated"
            >
                <div className="flex items-center justify-between border-b border-white/[0.05] px-3 py-2">
                    <span className="text-ui-dense font-medium text-zinc-200">Desk autonomy</span>
                    <button
                        type="button"
                        data-testid="autonomy-mode-toggle"
                        onClick={() => void setAutonomyMode(snap.mode === 'autonomous' ? 'paused' : 'autonomous')}
                        className="rounded-control border border-hairline px-2 py-0.5 text-ui-dense text-zinc-300 transition-colors hover:bg-white/[0.06]"
                    >
                        {snap.mode === 'autonomous' ? 'Pause' : 'Resume'}
                    </button>
                </div>

                <div className="space-y-2 px-3 py-2 text-ui-dense text-zinc-400">
                    <div className="flex items-center justify-between gap-2 rounded-control border border-hairline bg-zinc-950/60 px-2 py-1 text-ui-2xs" data-testid="autonomy-active-model">
                        <span className="text-zinc-500">Active model</span>
                        <span className="truncate font-mono text-zinc-300">
                            {activeProvider ? `${activeProvider.name} · ${activeModelLabel}` : activeModelLabel}
                        </span>
                    </div>
                    <p className="text-ui-2xs text-zinc-500" data-testid="autonomy-budget-line">
                        {snap.callsLastHour}/{MAX_BACKGROUND_CALLS_PER_HOUR} background calls this hour
                        {snap.backoffUntil ? ` · backing off ${Math.ceil((snap.backoffUntil - Date.now()) / 1000)}s` : ''}
                    </p>
                </div>

                <StandingWork />

                <div className="max-h-72 overflow-y-auto border-t border-hairline px-3 py-2 custom-scrollbar" data-testid="autonomy-feed">
                    <p className="mb-1.5 text-ui-2xs text-zinc-600">Activity · reversible</p>
                    {records.length === 0 && (
                        <p className="py-2 text-ui-dense text-zinc-600">Nothing yet — the desk runs quiet until a loop acts.</p>
                    )}
                    <ul className="space-y-1.5">
                        {records.slice(0, 14).map(r => (
                            <li key={r.id} className="rounded-control bg-zinc-950/60 px-2 py-1.5" data-testid="autonomy-record">
                                <div className="flex items-start justify-between gap-2">
                                    <div className="min-w-0 flex-1">
                                        <p className="text-ui-2xs text-zinc-500">
                                            <span className="font-mono">{SUBSYSTEM_TAG[r.subsystem]}</span>
                                            {' · '}{timeAgo(r.at)} ago{r.undoneAt ? ' · undone' : ''}
                                        </p>
                                        <p className={`text-ui-dense leading-4 ${r.undoneAt ? 'text-zinc-600 line-through' : 'text-zinc-300'}`}>{r.summary}</p>
                                    </div>
                                    {canUndoAutonomyRecord(r) && (
                                        <button
                                            type="button"
                                            data-testid={`autonomy-undo-${r.id}`}
                                            disabled={undoingId === r.id}
                                            onClick={() => {
                                                setUndoingId(r.id);
                                                void undoAutonomyRecord(r.id).finally(() => setUndoingId(null));
                                            }}
                                            className="shrink-0 rounded-control border border-hairline px-1.5 py-0.5 text-ui-2xs text-zinc-400 transition-colors hover:bg-white/[0.06] hover:text-zinc-100 disabled:opacity-40"
                                        >
                                            Undo
                                        </button>
                                    )}
                                </div>
                            </li>
                        ))}
                    </ul>
                </div>
            </div>
        </>
    );
};

/** The header pill: names the mode, opens the drawer. ONE control. */
export const AutonomyControl: React.FC<{ providers: ProviderConfig[] }> = ({ providers }) => {
    const snap = useSyncExternalStore(subscribeAutonomy, getAutonomySnapshot, getAutonomySnapshot);
    const [open, setOpen] = useState(false);
    const autonomous = snap.mode === 'autonomous';
    return (
        <div className="relative">
            <button
                type="button"
                data-testid="autonomy-control"
                aria-expanded={open}
                onClick={() => setOpen(v => !v)}
                title={autonomous
                    ? 'Background automation (watches, memory, and scheduled checks) — click to configure or pause'
                    : 'Background automation paused — click to resume'}
                className={`hit-target flex items-center gap-1 rounded-control px-1.5 py-1 text-ui-2xs font-mono transition-colors ${
                    autonomous ? 'text-zinc-300 hover:bg-white/[0.06]' : 'text-zinc-500 hover:bg-white/[0.06]'
                }`}
            >
                <span aria-hidden className={`h-1.5 w-1.5 rounded-full ${autonomous ? toneClass('positive', 'dot') : 'bg-zinc-600'}`} />
                {autonomous ? 'AUTO' : 'PAUSED'}
            </button>
            <AutonomyDrawer providers={providers} open={open} onClose={() => setOpen(false)} />
        </div>
    );
};

export default AutonomyDrawer;
