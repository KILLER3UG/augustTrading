import React, { useState, useCallback, useRef, useEffect } from 'react';
import { useFocusTrap } from '../../hooks/useFocusTrap';
import { useEscapeClose } from '../../hooks/useEscapeClose';
import { toneClass, TONE } from '../../utils/runStatus';
import { TrashIcon, CloseIcon } from './Icons';

/**
 * Asks before something is deleted, instead of the browser's confirm():
 * const ok = await confirm({ title: 'Delete?', message: 'This cannot be undone.' });
 * With `onUndo` a message offers to undo it for 5 seconds. With `typedConfirm: 'RESET'` the word must be typed first.
 */

export interface ConfirmOptions {
    title: string;
    message?: string;
    confirmLabel?: string;
    cancelLabel?: string;
    destructive?: boolean;
    /** If provided, an Undo button is shown for this many ms after confirm. */
    undoGraceMs?: number;
    onUndo?: () => void | Promise<void>;
    /** The text to type, exactly like this. */
    typedConfirm?: string;
    /** Override the default hint text shown above the input. */
    typedConfirmHint?: string;
    /** The button must be held for HOLD_TO_CONFIRM_MS. For things that can't be undone. */
    holdToConfirm?: boolean;
}

export const HOLD_TO_CONFIRM_MS = 600;

interface ConfirmState extends ConfirmOptions {
    open: boolean;
    resolve?: (ok: boolean) => void;
}

const DEFAULTS: Required<Omit<ConfirmOptions, 'onUndo' | 'message' | 'typedConfirm' | 'typedConfirmHint' | 'holdToConfirm'>> = {
    title: 'Confirm',
    confirmLabel: 'Confirm',
    cancelLabel: 'Cancel',
    destructive: true,
    undoGraceMs: 5000,
};

export function useConfirmDialog() {
    const [state, setState] = useState<ConfirmState>({ ...DEFAULTS, open: false });
    const [typedInput, setTypedInput] = useState('');
    const [undoVisible, setUndoVisible] = useState(false);
    const undoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const onUndoRef = useRef<(() => void | Promise<void>) | undefined>(undefined);

    const confirm = useCallback((opts: ConfirmOptions): Promise<boolean> => {
        return new Promise<boolean>((resolve) => {
            setState({
                ...DEFAULTS,
                ...opts,
                open: true,
                resolve,
            });
            setTypedInput('');
        });
    }, []);

    const close = useCallback((ok: boolean) => {
        setState(prev => {
            prev.resolve?.(ok);
            return { ...prev, open: false, resolve: undefined };
        });
        setTypedInput('');
    }, []);

    const handleCancel = useCallback(() => {
        close(false);
    }, [close]);

    const handleConfirm = useCallback(() => {
        const opts = state;
        close(true);
        // If undo is configured, show the toast and arm the callback.
        if (opts.onUndo && opts.undoGraceMs && opts.undoGraceMs > 0) {
            onUndoRef.current = opts.onUndo;
            setUndoVisible(true);
            if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
            undoTimerRef.current = setTimeout(() => {
                setUndoVisible(false);
                onUndoRef.current = undefined;
            }, opts.undoGraceMs);
        }
    }, [state, close]);

    const handleUndo = useCallback(async () => {
        const fn = onUndoRef.current;
        onUndoRef.current = undefined;
        setUndoVisible(false);
        if (undoTimerRef.current) {
            clearTimeout(undoTimerRef.current);
            undoTimerRef.current = null;
        }
        if (fn) {
            try {
                await fn();
            } catch (err) {
                console.error('[ConfirmDialog] Undo failed:', err);
            }
        }
    }, []);

    // Hold-to-confirm. The timer is the gate; the CSS fill only shows it.
    const [holding, setHolding] = useState(false);
    const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const cancelHold = useCallback(() => {
        if (holdTimerRef.current) {
            clearTimeout(holdTimerRef.current);
            holdTimerRef.current = null;
        }
        setHolding(false);
    }, []);
    const startHold = useCallback(() => {
        if (holdTimerRef.current) return;
        setHolding(true);
        holdTimerRef.current = setTimeout(() => {
            holdTimerRef.current = null;
            setHolding(false);
            handleConfirm();
        }, HOLD_TO_CONFIRM_MS);
    }, [handleConfirm]);
    // A dialog closed mid-hold (Escape, Cancel, backdrop) must never confirm.
    useEffect(() => {
        if (!state.open) cancelHold();
    }, [state.open, cancelHold]);
    useEffect(() => () => {
        if (holdTimerRef.current) clearTimeout(holdTimerRef.current);
    }, []);
    const isHoldKey = (e: React.KeyboardEvent): boolean => e.key === 'Enter' || e.key === ' ';

    // Keeps the focus inside, and gives it back afterwards.
    const dialogRef = useFocusTrap<HTMLDivElement>(state.open);
    useEscapeClose(state.open, handleCancel);

    // Cleanup any pending undo timer on unmount.
    useEffect(() => {
        return () => {
            if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
        };
    }, []);

    const ConfirmDialogComponent = (
        <>
            {state.open && (
                <div className="fixed inset-0 z-confirm flex items-center justify-center p-4">
                    <div
                        className="motion-backdrop-in absolute inset-0 bg-black/60"
                        onClick={handleCancel}
                    />
                    <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby="confirm-dialog-title" className="motion-dialog-in relative w-full max-w-md bg-surface-panel border border-hairline rounded-xl shadow-elevated overflow-hidden">
                        <div className="p-6">
                            <div className="flex items-start gap-4">
                                {state.destructive && (
                                    <div className={`flex-shrink-0 w-10 h-10 rounded-full ${TONE.negative.strongSurface} border ${toneClass('negative', 'border')} flex items-center justify-center ${toneClass('negative', 'text')}`}>
                                        <TrashIcon className="h-5 w-5" aria-hidden="true" />
                                    </div>
                                )}
                                <div className="flex-1 min-w-0">
                                     <h3 id="confirm-dialog-title" className="text-lg font-semibold text-zinc-100">{state.title}</h3>
                                    {state.message && (
                                        <p className="mt-1.5 text-ui-base text-zinc-400 leading-relaxed">{state.message}</p>
                                    )}
                                    {state.typedConfirm && (
                                        <div className="mt-4">
                                            <label
                                                htmlFor="confirm-typed-input"
                                                className="block text-ui-dense font-semibold first-letter:uppercase text-zinc-500"
                                            >
                                                {state.typedConfirmHint ?? `Type ${state.typedConfirm} to confirm`}
                                            </label>
                                            <input
                                                id="confirm-typed-input"
                                                data-testid="confirm-typed-input"
                                                type="text"
                                                value={typedInput}
                                                onChange={e => setTypedInput(e.target.value)}
                                                onKeyDown={e => {
                                                    if (e.key === 'Enter' && typedInput === state.typedConfirm) {
                                                        handleConfirm();
                                                    }
                                                }}
                                                autoComplete="off"
                                                spellCheck={false}
                                                autoFocus
                                                className={`mt-1.5 w-full rounded-control border border-line bg-surface-page px-2.5 py-1.5 font-figure text-ui-base text-zinc-100 placeholder-zinc-600 ${TONE.negative.focusBorder} focus:outline-none`}
                                                placeholder={state.typedConfirm}
                                            />
                                        </div>
                                    )}
                                </div>
                                <button
                                    onClick={handleCancel}
                                    className="flex-shrink-0 p-1.5 text-zinc-500 hover:text-zinc-300 rounded-control hover:bg-zinc-800 transition-colors"
                                    aria-label="Close"
                                >
                                    <CloseIcon className="h-4 w-4" aria-hidden="true" />
                                </button>
                            </div>
                        </div>
                        <div className="px-6 py-4 bg-surface-panel border-t border-hairline flex items-center justify-end gap-3">
                            {state.holdToConfirm && (
                                <span id="confirm-hold-hint" className="mr-auto text-ui-xs text-zinc-500">Hold to confirm</span>
                            )}
                            <button
                                onClick={handleCancel}
                                className="px-4 py-2 text-ui-base font-medium text-zinc-300 hover:text-white rounded-control hover:bg-zinc-800 transition-colors"
                            >
                                {state.cancelLabel}
                            </button>
                            <button
                                onClick={state.holdToConfirm ? undefined : handleConfirm}
                                onPointerDown={state.holdToConfirm ? startHold : undefined}
                                onPointerUp={state.holdToConfirm ? cancelHold : undefined}
                                onPointerLeave={state.holdToConfirm ? cancelHold : undefined}
                                onPointerCancel={state.holdToConfirm ? cancelHold : undefined}
                                onKeyDown={state.holdToConfirm ? e => {
                                    if (!isHoldKey(e)) return;
                                    e.preventDefault();
                                    if (!e.repeat) startHold();
                                } : undefined}
                                onKeyUp={state.holdToConfirm ? e => { if (isHoldKey(e)) cancelHold(); } : undefined}
                                disabled={state.typedConfirm !== undefined && typedInput !== state.typedConfirm}
                                data-testid="confirm-dialog-confirm"
                                data-hold={state.holdToConfirm ? 'true' : undefined}
                                aria-describedby={state.holdToConfirm ? 'confirm-hold-hint' : undefined}
                                className={`relative overflow-hidden touch-none select-none px-4 py-2 text-ui-base font-semibold rounded-control transition-colors ${state.destructive
                                    ? `${TONE.negative.solid} ${TONE.negative.solidHover} text-white disabled:bg-zinc-700 disabled:text-zinc-500`
                                    : 'bg-accent enabled:hover:bg-zinc-500 text-accent-ink disabled:bg-zinc-700 disabled:text-zinc-500'
                                    }`}
                            >
                                {state.holdToConfirm && (
                                    <span aria-hidden="true" className="hold-fill bg-white/25" data-holding={holding ? 'true' : 'false'} />
                                )}
                                <span className="relative">{state.confirmLabel}</span>
                            </button>
                        </div>
                    </div>
                </div>
            )}
            {/* role=status, so that a screen reader says it while there is still time to undo. */}
            {undoVisible && (
                <div role="status" className="fixed bottom-4 left-1/2 -translate-x-1/2 z-[130] animate-fade-in">
                    <div className="flex items-center gap-4 px-4 py-3 bg-zinc-800 border border-hairline rounded-bubble">
                        <span className="text-ui-base text-zinc-200">Action completed</span>
                        <button
                            type="button"
                            onClick={handleUndo}
                            className="text-ui-base font-semibold text-zinc-400 hover:text-zinc-300 transition-colors"
                        >
                            Undo
                        </button>
                    </div>
                </div>
            )}
        </>
    );

    return { confirm, ConfirmDialogComponent };
}
