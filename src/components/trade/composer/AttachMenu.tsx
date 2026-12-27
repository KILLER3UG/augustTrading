import React from 'react';
import { useEscapeClose } from '../../../hooks/useEscapeClose';
import { Brain, Camera, ChartBarIcon, FileText, Plus } from '../../shared/Icons';

/** Memory for this chat only. */
export interface ChatMemorySwitch {
    off: boolean;
    /** The chat has started, so the choice is fixed. */
    locked: boolean;
    /** Memory is off for every chat in Settings, so there is no switch here. */
    globallyOff: boolean;
    onToggle: () => void;
}

interface AttachMenuProps {
    ready: boolean;
    open: boolean;
    setOpen: React.Dispatch<React.SetStateAction<boolean>>;
    onPickFiles: () => void;
    canCapture: boolean;
    onCaptureChart: () => void;
    chatMemory?: ChatMemorySwitch;
    hasText: boolean;
    canAnalyze: boolean;
    onFullAnalysis: () => void;
}

/** The + button and its menu. */
export const AttachMenu: React.FC<AttachMenuProps> = ({
    ready, open, setOpen, onPickFiles, canCapture, onCaptureChart, chatMemory, hasText, canAnalyze, onFullAnalysis,
}) => {
    useEscapeClose(open, () => setOpen(false));
    return (
        <div className="relative">
            <button type="button" onClick={() => setOpen(v => !v)} disabled={!ready}
                title="Attach to this message" aria-label="Attach to this message" aria-expanded={open}
                className="flex h-8 w-8 items-center justify-center rounded-full text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200 disabled:opacity-40">
                <Plus className="h-[18px] w-[18px]" aria-hidden="true" />
            </button>
            {open && (
                <>
                    <div className="fixed inset-0 z-shield" aria-hidden onClick={() => setOpen(false)} />
                    <div className="motion-popover-in absolute bottom-10 left-0 z-shield w-52 rounded-card border border-hairline bg-surface-panel p-1 shadow-elevated" data-testid="attach-menu">
                        <button type="button" onClick={() => { setOpen(false); onPickFiles(); }}
                            className="flex w-full items-center gap-2.5 rounded-control px-2.5 py-2 text-left text-ui-dense text-zinc-300 transition-colors hover:bg-zinc-800 hover:text-zinc-100">
                            <FileText className="h-3.5 w-3.5 text-zinc-500" aria-hidden="true" /> Upload files &amp; images
                        </button>
                        <button type="button" onClick={() => { setOpen(false); onCaptureChart(); }}
                            disabled={!canCapture} title={canCapture ? undefined : 'Chart not ready'}
                            className="flex w-full items-center gap-2.5 rounded-control px-2.5 py-2 text-left text-ui-dense text-zinc-300 transition-colors hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-40">
                            <Camera className="h-3.5 w-3.5 text-zinc-500" aria-hidden="true" /> Screenshot chart
                        </button>
                        {chatMemory && !chatMemory.globallyOff && (
                            <button type="button" role="switch" data-testid="composer-memory-toggle"
                                aria-label="Memory for this chat"
                                aria-checked={!chatMemory.off}
                                disabled={chatMemory.locked}
                                onClick={chatMemory.onToggle}
                                title={chatMemory.locked
                                    ? `Memory is ${chatMemory.off ? 'off' : 'on'} for this chat — it is set before the first message. Start a new chat to change it.`
                                    : chatMemory.off
                                        ? 'Memory is off for this chat: nothing is read from or saved to memory. Turn it back on before you send.'
                                        : 'Turn memory off for this chat only: nothing is read from or saved to memory. Set before the first message.'}
                                className="flex w-full items-center gap-2.5 rounded-control px-2.5 py-2 text-left text-ui-dense text-zinc-300 transition-colors hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-40">
                                <Brain className="h-3.5 w-3.5 text-zinc-500" aria-hidden="true" />
                                <span className="flex-1">Memory</span>
                                <span className="font-figure text-ui-2xs text-zinc-500">{chatMemory.off ? 'off' : 'on'}</span>
                            </button>
                        )}
                        <div aria-hidden="true" className="my-1 border-t border-hairline" />
                        <button type="button" data-testid="composer-full-analysis"
                            onClick={() => { setOpen(false); onFullAnalysis(); }}
                            disabled={!canAnalyze}
                            title={hasText
                                ? 'Run the full analysis (live market data + tools + trade plan) on this request'
                                : 'Type a request to run the full analysis'}
                            className="flex w-full items-center gap-2.5 rounded-control px-2.5 py-2 text-left text-ui-dense text-zinc-300 transition-colors hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-40">
                            <ChartBarIcon className="h-3.5 w-3.5 text-zinc-500" aria-hidden="true" /> Full analysis
                        </button>
                    </div>
                </>
            )}
        </div>
    );
};

export const MemoryOffPill: React.FC = () => (
    <span data-testid="composer-memory-off-pill"
        title="Memory is off for this chat: nothing is read from or saved to memory, and past chats are not searched."
        className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full border border-hairline px-2.5 font-figure text-ui-2xs text-zinc-400">
        <Brain className="h-3 w-3" aria-hidden="true" /><span className="line-through">memory</span>
    </span>
);
