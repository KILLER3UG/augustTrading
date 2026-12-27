/**
 * Toast Notification System
 * Provides visual feedback for user actions and errors
 */

import React, { createContext, useContext, useState, useCallback, useEffect, useMemo, useRef } from 'react';
import { AlertCircle, AlertTriangle, CheckCircle, Info, X } from './Icons';
import { useFlipList } from '../../hooks/useFlipList';
import { DONE, toneClass } from '../../utils/runStatus';

type ToastType = 'success' | 'error' | 'warning' | 'info';

export interface Toast {
    id: string;
    type: ToastType;
    title: string;
    message?: string;
    duration?: number;
    action?: {
        label: string;
        onClick: () => void;
    };
}

interface ToastContextType {
    toasts: Toast[];
    addToast: (toast: Omit<Toast, 'id'>) => string;
    removeToast: (id: string) => void;
}

const ToastContext = createContext<ToastContextType | undefined>(undefined);

const useToast = () => {
    const context = useContext(ToastContext);
    if (!context) {
        throw new Error('useToast must be used within a ToastProvider');
    }
    return context;
};

/** Max toasts stacked in the column before the "+N more" cap kicks in. */
const MAX_VISIBLE_TOASTS = 4;
/** Matches --motion-fast: hold the card mounted for its exit before removing it. */
const TOAST_EXIT_MS = 150;

// Convenience methods
export const useToastActions = () => {
    const { addToast } = useToast();

    // Always the same object, so that callers can depend on it.
    return useMemo(() => ({
        success: (title: string, message?: string, action?: Toast['action']) =>
            addToast({ type: 'success', title, message, action, duration: action ? 15_000 : undefined }),
        error: (title: string, message?: string, action?: Toast['action']) =>
            addToast({ type: 'error', title, message, action, duration: 8000 }),
        // `durationMs` is for longer texts, which need more time to read.
        warning: (title: string, message?: string, durationMs?: number) =>
            addToast({ type: 'warning', title, message, ...(durationMs ? { duration: durationMs } : {}) }),
        /** `durationMs` 0 keeps it until the trader dismisses it. */
        info: (title: string, message?: string, action?: Toast['action'], durationMs?: number) =>
            addToast({ type: 'info', title, message, action, duration: durationMs }),
    }), [addToast]);
};

export const ToastProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
    const [toasts, setToasts] = useState<Toast[]>([]);

    const addToast = useCallback((toast: Omit<Toast, 'id'>) => {
        const id = `toast-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
        setToasts(prev => [...prev, { ...toast, id }]);
        return id;
    }, []);

    const removeToast = useCallback((id: string) => {
        setToasts(prev => prev.filter(t => t.id !== id));
    }, []);

    return (
        <ToastContext.Provider value={{ toasts, addToast, removeToast }}>
            {children}
            <ToastContainer />
        </ToastContext.Provider>
    );
};

const ToastContainer: React.FC = () => {
    const { toasts, removeToast } = useToast();
    // At most 4 at once, the rest behind "+N more".
    const [expanded, setExpanded] = useState(false);
    const visibleToasts = expanded ? toasts : toasts.slice(-MAX_VISIBLE_TOASTS);
    const hiddenCount = toasts.length - visibleToasts.length;
    // A dismissed toast's neighbours slide into its place instead of jumping.
    const flipRef = useFlipList<HTMLDivElement>(visibleToasts.map(t => t.id).join('|'));

    return (
        /* At the bottom left, where they cover neither the chart nor the dock. The newest is nearest the corner. */
        <div ref={flipRef} className="toast-stack pointer-events-none fixed bottom-[calc(env(safe-area-inset-bottom,0px)+1rem)] left-4 z-confirm flex w-[min(24rem,calc(100vw-2rem))] flex-col gap-3">
            {hiddenCount > 0 && !expanded && (
                <button
                    type="button"
                    onClick={() => setExpanded(true)}
                    className="pointer-events-auto self-start rounded-full border border-hairline bg-surface-panel/90 px-2.5 py-1 text-ui-xs font-semibold text-zinc-400 shadow-elevated transition-colors hover:text-zinc-200"
                >
                    +{hiddenCount} more
                </button>
            )}
            {visibleToasts.map(toast => (
                <div key={toast.id} data-flip-key={toast.id} className="pointer-events-none flex flex-col">
                    <ToastItem toast={toast} onDismiss={() => removeToast(toast.id)} />
                </div>
            ))}
        </div>
    );
};

const ToastItem: React.FC<{ toast: Toast; onDismiss: () => void }> = ({ toast, onDismiss }) => {
    const duration = toast.duration ?? 5000;
    // The time stops while the mouse or the focus is on it (WCAG 2.2.1).
    const [paused, setPaused] = useState(false);
    // In a ref, so that a new toast doesn't start the time of the others again.
    const onDismissRef = useRef(onDismiss);
    onDismissRef.current = onDismiss;
    // First the animation, then it is removed. All ways to close go through here, so it can't happen twice.
    const [leaving, setLeaving] = useState(false);
    const leavingRef = useRef(false);
    const requestDismiss = useCallback(() => {
        if (leavingRef.current) return;
        leavingRef.current = true;
        setLeaving(true);
        window.setTimeout(() => onDismissRef.current(), TOAST_EXIT_MS);
    }, []);

    useEffect(() => {
        if (duration <= 0 || paused || leavingRef.current) return;
        const timer = setTimeout(requestDismiss, duration);
        return () => clearTimeout(timer);
    }, [duration, paused, requestDismiss]);

    // Only the icon has a colour. Green is for the market, so a success isn't green.
    const typeStyles = {
        success: DONE.text,
        error: toneClass('negative'),
        warning: 'text-zinc-400',
        info: 'text-zinc-400',
    };

    const renderIcon = (type: ToastType) => {
        const tone = typeStyles[type];
        switch (type) {
            case 'success':
                return <CheckCircle className={`h-4 w-4 shrink-0 ${tone}`} aria-hidden="true" />;
            case 'error':
                return <AlertCircle className={`h-4 w-4 shrink-0 ${tone}`} aria-hidden="true" />;
            case 'warning':
                return <AlertTriangle className={`h-4 w-4 shrink-0 ${tone}`} aria-hidden="true" />;
            case 'info':
            default:
                return <Info className={`h-4 w-4 shrink-0 ${tone}`} aria-hidden="true" />;
        }
    };

    return (
        <div
            className={`pointer-events-auto relative overflow-hidden rounded-card border border-hairline bg-surface-panel p-3.5 shadow-elevated ${leaving ? 'motion-toast-out' : 'motion-toast-in'}`}
            onMouseEnter={() => setPaused(true)}
            onMouseLeave={() => setPaused(false)}
            onFocus={() => setPaused(true)}
            onBlur={() => setPaused(false)}
            // The role decides how urgently a screen reader says it. Don't add `aria-live`, it would win.
            role={toast.type === 'error' ? 'alert' : 'status'}
        >
            <div className="flex items-start gap-3">
                <span className="mt-0.5">{renderIcon(toast.type)}</span>
                <div className="min-w-0 flex-1">
                    <p className="text-ui-sm font-semibold leading-5 text-zinc-100">{toast.title}</p>
                    {toast.message && (
                        <p className="mt-1 text-ui-dense leading-relaxed text-zinc-400">{toast.message}</p>
                    )}
                    {toast.action && (
                        <button
                            onClick={() => {
                                toast.action!.onClick();
                                requestDismiss();
                            }}
                            className="mt-3 rounded-control bg-white/[0.06] px-3 py-1.5 text-ui-dense font-medium text-zinc-200 transition-colors hover:bg-white/[0.1]"
                        >
                            {toast.action.label}
                        </button>
                    )}
                </div>
                <button
                    onClick={requestDismiss}
                    className="-mr-1 -mt-1 rounded-control p-1 text-zinc-500 transition-colors hover:bg-white/[0.06] hover:text-zinc-200"
                    aria-label="Dismiss"
                >
                    <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
            </div>
        </div>
    );
};

export default ToastProvider;
