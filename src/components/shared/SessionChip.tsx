/**
 * Shows which market session is running, Asia, London or New York, with details on click. It gets everything from
 * SessionService itself. The details close on Escape or a click outside; the focus stays on the button, because there
 * may be nothing to click inside.
 */
import React, { useEffect, useId, useRef, useState } from 'react';
import { ActivityIcon } from './Icons';
import {
    getSessionContext, getAllSessionsStatus,
    SessionContext, SessionStatus,
} from '../../services/infrastructure/SessionService';

/** The short names on the button. In an overlap both are named; outside all sessions it shows when the next one opens. */
const SESSION_CHIP_LABEL: Record<SessionContext['currentSession'], string> = {
    asian: 'Asia', london: 'London', new_york: 'New York',
    overlap: 'London · NY', off_hours: 'Off hours',
};

interface SessionChipProps {
    align?: 'left' | 'right';
}

const SessionChip: React.FC<SessionChipProps> = ({ align = 'right' }) => {
    const popoverId = useId();
    const [sessionContext, setSessionContext] = useState<SessionContext | null>(null);
    const [allSessions, setAllSessions] = useState<SessionStatus[]>([]);
    const [isSessionModalOpen, setIsSessionModalOpen] = useState(false);
    const sessionModalRef = useRef<HTMLDivElement>(null);

    // Every 5 seconds, and not while the tab is hidden.
    useEffect(() => {
        const updateSessions = () => {
            setSessionContext(getSessionContext());
            setAllSessions(getAllSessionsStatus());
        };

        updateSessions();

        let interval: ReturnType<typeof setInterval>;
        const startInterval = () => {
            interval = setInterval(updateSessions, 5000);
        };
        const stopInterval = () => {
            clearInterval(interval);
        };

        const handleVisibilityChange = () => {
            if (document.visibilityState === 'visible') {
                updateSessions(); // Refresh immediately on return
                startInterval();
            } else {
                stopInterval();
            }
        };

        startInterval();
        document.addEventListener('visibilitychange', handleVisibilityChange);

        return () => {
            stopInterval();
            document.removeEventListener('visibilitychange', handleVisibilityChange);
        };
    }, []);

    // Escape and a click outside both put the disclosure away; no focus trap
    // (see the header comment).
    useEffect(() => {
        if (!isSessionModalOpen) return;
        const handleEscape = (event: KeyboardEvent) => {
            if (event.key === 'Escape') setIsSessionModalOpen(false);
        };
        document.addEventListener('keydown', handleEscape);
        return () => document.removeEventListener('keydown', handleEscape);
    }, [isSessionModalOpen]);

    useEffect(() => {
        const handleClickOutside = (event: MouseEvent) => {
            if (sessionModalRef.current && !sessionModalRef.current.contains(event.target as Node)) {
                setIsSessionModalOpen(false);
            }
        };

        if (isSessionModalOpen) {
            document.addEventListener('mousedown', handleClickOutside);
        }
        return () => document.removeEventListener('mousedown', handleClickOutside);
    }, [isSessionModalOpen]);

    // Format minutes into hours/min
    const formatDuration = (minutes: number) => {
        const h = Math.floor(minutes / 60);
        const m = minutes % 60;
        if (h > 0) return `${h}h ${m}m`;
        return `${m}m`;
    };

    if (!sessionContext) return null;

    return (
        <div className="relative flex items-center" ref={sessionModalRef}>
            <button
                type="button"
                data-testid="session-chip"
                onClick={() => setIsSessionModalOpen(!isSessionModalOpen)}
                className="flex items-center gap-1.5 hit-target rounded-full border border-transparent px-2 py-1 text-ui-xs font-medium text-zinc-400 whitespace-nowrap transition-colors duration-[150ms] ease-[var(--ease-snappy)] hover:border-line hover:bg-white/[0.04] hover:text-zinc-200 focus-visible:ring-2 focus-visible:ring-zinc-500"
                aria-expanded={isSessionModalOpen}
                aria-controls={popoverId}
                aria-haspopup="dialog"
                title={sessionContext.sessionName}
            >
                <span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${sessionContext.currentSession === 'off_hours' ? 'bg-zinc-600' : 'bg-zinc-300'}`} />
                <span className="flex items-baseline gap-1">
                    <span className="font-medium">{SESSION_CHIP_LABEL[sessionContext.currentSession]}</span>
                    {sessionContext.currentSession === 'off_hours' && (
                        <span className="text-zinc-600">
                            · next {SESSION_CHIP_LABEL[sessionContext.nextSession]} in {formatDuration(sessionContext.minutesToNextSession)}
                        </span>
                    )}
                </span>
            </button>

            {isSessionModalOpen && (
                <div id={popoverId} role="dialog" aria-label="Session details" className={`motion-popover-down absolute top-full ${align === 'left' ? 'left-0 mt-1.5' : 'right-0 mr-2 mt-2'} w-80 max-w-[calc(100vw-1rem)] max-sm:fixed max-sm:inset-x-2 max-sm:top-[calc(env(safe-area-inset-top,0px)+4.25rem)] max-sm:mt-0 max-sm:w-auto bg-surface-panel border border-hairline rounded-xl shadow-elevated overflow-hidden z-drawer`}>
                    <div className="p-3 bg-surface-panel">
                        <div className="text-ui-xs font-bold text-zinc-500 mb-2">Sessions</div>
                        <div className="space-y-2">
                            {allSessions.map(session => (
                                <div key={session.id} className="flex items-center justify-between text-ui-sm py-0.5">
                                    <div className="flex items-center gap-2 min-w-0">
                                        <div className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${session.isOpen ? 'bg-zinc-300' : 'bg-zinc-700'}`} />
                                        <span className={session.isOpen ? 'text-white font-medium truncate' : 'text-zinc-500 truncate'} title={session.name.replace(' Session', '')}>{session.name.replace(' Session', '')}</span>
                                    </div>
                                    <div className="flex items-center gap-1.5 flex-shrink-0">
                                        <span className="text-ui-2xs px-1.5 py-0 rounded-full border whitespace-nowrap border-hairline text-zinc-300 bg-white/[0.04]">
                                            {session.volatility}
                                        </span>
                                        <div className="text-right w-28 whitespace-nowrap relative">
                                            {session.isOpen ? (
                                                <span className="text-ui-xs text-zinc-300 font-figure">
                                                    Closes in {formatDuration(session.closesInMinutes)}
                                                </span>
                                            ) : (
                                                <span className="text-ui-xs text-zinc-500 font-figure">
                                                    Opens in {formatDuration(session.opensInMinutes)}
                                                </span>
                                            )}
                                        </div>
                                    </div>
                                </div>
                            ))}
                        </div>
                        {sessionContext.warnings.length > 0 && (
                            <div className="mt-3 pt-2 border-t border-hairline">
                                <div className="flex items-center gap-1.5 text-zinc-300 mb-1">
                                    <ActivityIcon className="w-3 h-3" aria-hidden="true" />
                                    <span className="text-ui-xs font-bold">Market Condition</span>
                                </div>
                                <div className="text-ui-xs text-zinc-400 leading-tight">
                                    {sessionContext.warnings[0]}
                                </div>
                            </div>
                        )}
                    </div>
                </div>
            )}
        </div>
    );
};

export default React.memo(SessionChip);
