import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useEscapeClose } from '../../hooks/useEscapeClose';
import { useFocusTrap } from '../../hooks/useFocusTrap';
import {
    ensureAgentProfile,
    listProfilesWithSummary,
    type ProfileSummary,
} from '../../services/infrastructure/profileDirectory';
import { TONE } from '../../utils/runStatus';
import { Plus, SwitchUserIcon } from '../shared/Icons';

interface ProfileCompareModalProps {
    open: boolean;
    activeUsername: string | null;
    onClose: () => void;
    onSelectProfile: (username: string) => void;
}

const fmtUsd = (n: number): string => {
    const abs = Math.abs(n).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return n < 0 ? `-$${abs}` : `$${abs}`;
};

const fmtSignedUsd = (n: number): string => (n > 0 ? `+${fmtUsd(n)}` : fmtUsd(n));

/**
 * Side-by-side multi-profile arena view: portalled to `document.body` at
 * `z-modal` (never trapped inside `<aside>` or `<main>`), focus-trapped, and
 * keyboard-accessible.
 */
export const ProfileCompareModal: React.FC<ProfileCompareModalProps> = ({
    open,
    activeUsername,
    onClose,
    onSelectProfile,
}) => {
    const [profiles, setProfiles] = useState<ProfileSummary[]>([]);
    const [globalMemoryCount, setGlobalMemoryCount] = useState(0);
    const [loading, setLoading] = useState(false);
    const [newName, setNewName] = useState('');
    const [creating, setCreating] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const refreshSeqRef = useRef(0);

    useEscapeClose(open, onClose);
    const dialogRef = useFocusTrap<HTMLDivElement>(open);

    const refresh = useCallback(async () => {
        const seq = ++refreshSeqRef.current;
        setLoading(true);
        setError(null);
        try {
            const res = await listProfilesWithSummary();
            if (seq !== refreshSeqRef.current) return;
            setProfiles(res.profiles);
            setGlobalMemoryCount(res.globalMemoryCount);
        } catch (err) {
            if (seq !== refreshSeqRef.current) return;
            setError(err instanceof Error ? err.message : 'Could not load profiles');
        } finally {
            if (seq === refreshSeqRef.current) setLoading(false);
        }
    }, []);

    useEffect(() => {
        if (!open) { refreshSeqRef.current += 1; return; }
        void refresh();
        return () => { refreshSeqRef.current += 1; };
    }, [open, activeUsername, refresh]);

    const handleCreate = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!newName.trim() || creating) return;
        setCreating(true);
        setError(null);
        try {
            const res = await ensureAgentProfile(newName.trim(), { enablePaper: true });
            if (!res.ok) {
                setError(res.error);
                return;
            }
            setNewName('');
            await refresh();
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed to create profile');
        } finally {
            setCreating(false);
        }
    };

    if (!open || typeof document === 'undefined') return null;

    return createPortal(
        <div
            data-testid="profile-compare-modal"
            role="dialog"
            aria-modal="true"
            aria-label="Compare profiles"
            className="fixed inset-0 z-modal flex items-center justify-center bg-black/70 p-4"
            onClick={onClose}
        >
            <div
                ref={dialogRef}
                tabIndex={-1}
                className="flex max-h-[85vh] w-full max-w-4xl flex-col overflow-hidden rounded-card border border-hairline bg-surface-panel shadow-elevated focus:outline-none"
                onClick={e => e.stopPropagation()}
            >
                <div className="flex items-center justify-between gap-3 border-b border-hairline px-5 py-3.5">
                    <div className="min-w-0">
                        <h2 className="text-ui-base font-medium text-zinc-100">Profiles &amp; live paper positions</h2>
                        <p className="text-ui-xs text-zinc-400">
                            {profiles.length} {profiles.length === 1 ? 'profile' : 'profiles'} · {globalMemoryCount} shared global {globalMemoryCount === 1 ? 'memory' : 'memories'}
                        </p>
                    </div>
                    <div className="flex items-center gap-2">
                        <button
                            type="button"
                            onClick={() => void refresh()}
                            disabled={loading}
                            className="rounded-control border border-hairline px-2.5 py-1.5 text-ui-xs text-zinc-300 transition-colors hover:bg-zinc-800 focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:opacity-50"
                        >
                            {loading ? 'Refreshing…' : 'Refresh'}
                        </button>
                        <button
                            type="button"
                            onClick={onClose}
                            aria-label="Close compare profiles"
                            className="rounded-control border border-hairline px-2.5 py-1.5 text-ui-xs text-zinc-300 transition-colors hover:bg-zinc-800 focus-visible:ring-2 focus-visible:ring-zinc-400"
                        >
                            Close
                        </button>
                    </div>
                </div>

                <form onSubmit={e => void handleCreate(e)} className="flex flex-wrap items-center gap-2 border-b border-hairline bg-surface-page/50 px-5 py-3">
                    <input
                        type="text"
                        value={newName}
                        onChange={e => setNewName(e.target.value)}
                        placeholder="New profile name (e.g. codex, gemini, claude)"
                        data-testid="profile-compare-new-name"
                        className="min-w-56 flex-1 rounded-control border border-hairline bg-surface-page px-3 py-1.5 text-ui-sm text-zinc-100 placeholder:text-zinc-500 focus:border-zinc-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
                    />
                    <button
                        type="submit"
                        disabled={!newName.trim() || creating}
                        data-testid="profile-compare-create"
                        className="flex items-center gap-1.5 rounded-control border border-line bg-zinc-800 px-3 py-1.5 text-ui-xs font-medium text-zinc-100 transition-colors hover:bg-zinc-700 focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:opacity-50"
                    >
                        <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                        Create profile
                    </button>
                </form>

                {error && (
                    <div className={`border-b ${TONE.negative.border} ${TONE.negative.surface} px-5 py-2 text-ui-xs ${TONE.negative.softText}`}>
                        {error}
                    </div>
                )}

                <div className="flex-1 overflow-y-auto px-5 py-4">
                    {profiles.length === 0 && !loading ? (
                        <p className="py-8 text-center text-ui-sm text-zinc-500">No profiles found yet.</p>
                    ) : (
                        <div className="space-y-3">
                            {profiles.map(p => {
                                const pnlTone = p.unrealizedPnlUsd > 0 ? TONE.positive.softText
                                    : p.unrealizedPnlUsd < 0 ? TONE.negative.softText : 'text-zinc-400';
                                return (
                                    <div
                                        key={p.username}
                                        data-testid={`profile-compare-row-${p.username}`}
                                        className="rounded-card border border-hairline bg-surface-page/70 p-3.5"
                                    >
                                        <div className="flex flex-wrap items-center justify-between gap-2">
                                            <div className="flex min-w-0 items-center gap-2.5">
                                                <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-control border border-line text-ui-xs font-medium text-zinc-200">
                                                    {p.username.charAt(0).toUpperCase()}
                                                </span>
                                                <div className="min-w-0">
                                                    <div className="flex items-center gap-2">
                                                        <span className="text-ui-sm font-medium text-zinc-100">{p.username}</span>
                                                        {p.isActive && (
                                                            <span className="rounded-full border border-line px-1.5 py-0.5 text-ui-2xs text-zinc-300">Active</span>
                                                        )}
                                                        {p.killSwitchActive && (
                                                            <span className={`rounded-full border ${TONE.negative.border} ${TONE.negative.surface} px-1.5 py-0.5 text-ui-2xs ${TONE.negative.softText}`}>
                                                                Kill switch
                                                            </span>
                                                        )}
                                                    </div>
                                                    {(p.bio || p.tradingStyle) && (
                                                        <p className="break-words text-ui-xs text-zinc-300">
                                                            {p.bio || p.tradingStyle}
                                                            {p.bio && p.tradingStyle ? ` · ${p.tradingStyle}` : ''}
                                                        </p>
                                                    )}
                                                    <p className="text-ui-xs text-zinc-400">
                                                        Equity <span className="font-mono text-zinc-200">{fmtUsd(p.equityUsd)}</span>
                                                        {' · '}uPnL <span className={`font-mono ${pnlTone}`}>{fmtSignedUsd(p.unrealizedPnlUsd)}</span>
                                                        {' · '}DD <span className="font-mono text-zinc-300">{p.dailyDrawdownPct.toFixed(2)}%</span>
                                                        {' · '}{p.closedTradesCount} closed · {p.openSignalsCount} open signals · {p.memoryCount} memories
                                                    </p>
                                                </div>
                                            </div>
                                            {!p.isActive && (
                                                <button
                                                    type="button"
                                                    data-testid={`profile-switch-to-${p.username}`}
                                                    onClick={() => { onSelectProfile(p.username); onClose(); }}
                                                    className="flex items-center gap-1.5 rounded-control border border-hairline px-2.5 py-1.5 text-ui-xs text-zinc-200 transition-colors hover:bg-zinc-800 focus-visible:ring-2 focus-visible:ring-zinc-400"
                                                >
                                                    <SwitchUserIcon className="h-3.5 w-3.5 text-zinc-400" aria-hidden="true" />
                                                    Switch
                                                </button>
                                            )}
                                        </div>

                                        {p.openPositions.length > 0 ? (
                                            <div className="mt-3 overflow-x-auto rounded-control border border-hairline">
                                                <table className="w-full text-left text-ui-xs">
                                                    <thead className="border-b border-hairline bg-surface-panel/60 text-zinc-400">
                                                        <tr>
                                                            <th className="px-2.5 py-1.5 font-medium">Symbol</th>
                                                            <th className="px-2.5 py-1.5 font-medium">Side</th>
                                                            <th className="px-2.5 py-1.5 font-medium">Entry</th>
                                                            <th className="px-2.5 py-1.5 font-medium">SL / TP</th>
                                                            <th className="px-2.5 py-1.5 font-medium">Risk</th>
                                                            <th className="px-2.5 py-1.5 font-medium">Strategy</th>
                                                        </tr>
                                                    </thead>
                                                    <tbody className="divide-y divide-hairline">
                                                        {p.openPositions.map(pos => {
                                                            const sideTone = pos.side === 'long' ? TONE.positive.softText : TONE.negative.softText;
                                                            return (
                                                                <tr key={pos.id} className="text-zinc-200">
                                                                    <td className="px-2.5 py-1.5 font-mono">{pos.symbol}</td>
                                                                    <td className={`px-2.5 py-1.5 font-mono uppercase ${sideTone}`}>{pos.side} {pos.leverage}x</td>
                                                                    <td className="px-2.5 py-1.5 font-mono">{pos.entryPrice}</td>
                                                                    <td className="px-2.5 py-1.5 font-mono text-zinc-400">
                                                                        {pos.stopLoss} / {pos.takeProfits.join(', ') || '—'}
                                                                    </td>
                                                                    <td className="px-2.5 py-1.5 font-mono text-zinc-300">{fmtUsd(pos.riskUsd)}</td>
                                                                    <td className="max-w-48 truncate px-2.5 py-1.5 text-zinc-400">{pos.strategy}</td>
                                                                </tr>
                                                            );
                                                        })}
                                                    </tbody>
                                                </table>
                                            </div>
                                        ) : (
                                            <p className="mt-2 text-ui-xs text-zinc-500">
                                                No open positions{p.pendingOrdersCount > 0 ? ` · ${p.pendingOrdersCount} pending limit ${p.pendingOrdersCount === 1 ? 'order' : 'orders'}` : ''}.
                                            </p>
                                        )}
                                    </div>
                                );
                            })}
                        </div>
                    )}
                </div>
            </div>
        </div>,
        document.body,
    );
};

export default React.memo(ProfileCompareModal);
