/**
 * ModalShell — the shared backdrop, panel, header close button and Cancel
 * footer of a blocking dialog. The dialog owns its content: `header` (title +
 * description), `children` (body) and `actions` (the primary button beside
 * Cancel). Escape, the focus trap and the backdrop/panel classes live here so
 * every dialog that uses it behaves the same. The trap matters: a blocking
 * overlay that lets Tab walk onto the page behind it strands focus there
 * (O-66).
 */

import React from 'react';
import { X } from './Icons';
import { useEscapeClose } from '../../hooks/useEscapeClose';
import { useFocusTrap } from '../../hooks/useFocusTrap';

export interface ModalShellProps {
    open: boolean;
    onClose: () => void;
    /** Accessible name of the dialog. */
    ariaLabel: string;
    /** Accessible label of the header close button. */
    closeLabel: string;
    /** Panel size/scroll modifiers on top of the shared panel classes. */
    panelClassName?: string;
    panelTestId?: string;
    /** Title + description block beside the close button. */
    header: React.ReactNode;
    children: React.ReactNode;
    /** Footer action(s) rendered after Cancel. */
    actions: React.ReactNode;
}

export const ModalShell: React.FC<ModalShellProps> = ({
    open,
    onClose,
    ariaLabel,
    closeLabel,
    panelClassName = '',
    panelTestId,
    header,
    children,
    actions,
}) => {
    useEscapeClose(open, onClose);
    const dialogRef = useFocusTrap<HTMLDivElement>(open);
    if (!open) return null;

    return (
        <div className="motion-backdrop-in fixed inset-0 z-modal flex items-center justify-center bg-black/60 p-4" ref={dialogRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label={ariaLabel}>
            <div className={`motion-dialog-in w-full rounded-2xl border border-hairline bg-surface-page p-6 shadow-elevated ${panelClassName}`} data-testid={panelTestId}>
                <div className="flex items-start justify-between">
                    <div>{header}</div>
                    <button
                        type="button"
                        onClick={onClose}
                        aria-label={closeLabel}
                        className="rounded-control p-1.5 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200 transition-colors"
                    >
                        <X className="h-4 w-4" aria-hidden="true" />
                    </button>
                </div>

                {children}

                <div className="mt-6 flex items-center justify-end gap-2">
                    <button
                        type="button"
                        onClick={onClose}
                        className="rounded-control px-4 py-2 text-ui-caption font-semibold text-zinc-400 hover:text-zinc-200"
                    >
                        Cancel
                    </button>
                    {actions}
                </div>
            </div>
        </div>
    );
};

export default ModalShell;
