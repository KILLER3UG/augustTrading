import React, { useState } from 'react';
import type { LiveEntry } from '../../../services/trade/chatStore';
import { stageTurnRevert } from '../../../services/trade/turnRevertStore';
import { summarizeCollapsiblePrompt } from '../../../utils/uiFormatting';
import { CopyChip, RetryChip } from '../../shared/chatChips';
import { Camera, FileText } from '../../shared/Icons';
import type { TranscriptRowActions } from './transcriptActions';

/** A small label takes its place when the picture cannot be read, as after restoring a backup. */
const AttachmentImage: React.FC<{ src: string }> = ({ src }) => {
    const [failed, setFailed] = useState(false);
    if (failed) {
        return (
            <span
                data-testid="chat-attachment-fallback"
                className="flex items-center gap-1.5 rounded-control border border-hairline bg-surface-panel/50 px-2.5 py-1.5 text-ui-dense text-zinc-500"
            >
                <Camera className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                Chart snapshot
            </span>
        );
    }
    return (
        <img
            src={src}
            alt="attached chart"
            onError={() => setFailed(true)}
            className="max-h-40 rounded-bubble border border-hairline object-contain"
        />
    );
};

interface PromptActionsProps {
    text: string;
    onRetry: () => void;
    onRewind?: () => void;
}

const PromptActions: React.FC<PromptActionsProps> = ({ text, onRetry, onRewind }) => (
    <>
        <CopyChip text={text} />
        <RetryChip onRetry={onRetry} />
        {onRewind && (
            <button
                type="button"
                data-testid="rewind-prompt-btn"
                onClick={onRewind}
                title="Rewind session to this prompt (undoable)"
                className="hover-instant inline-flex h-6 min-w-6 items-center rounded-control px-1.5 text-ui-2xs text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
            >
                Rewind
            </button>
        )}
    </>
);

const ACTIONS_ON_HOVER = 'opacity-0 transition-opacity group-hover/user:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100';

/** The trader's message. A long one starts closed, as one line. */
const PromptBubble: React.FC<PromptActionsProps & { answerStreaming: boolean }> = ({ answerStreaming, ...actions }) => {
    const { text } = actions;
    const [expanded, setExpanded] = useState(false);
    const summary = summarizeCollapsiblePrompt(text);

    if (summary.collapsible && !expanded) {
        return (
            <div className="user-bubble-measure flex max-w-[78%] flex-col items-end">
                <button
                    type="button"
                    data-testid="collapsed-prompt-pill"
                    onClick={() => setExpanded(true)}
                    aria-expanded={false}
                    title="Expand full message"
                    className="flex items-center gap-2 rounded-bubble bg-zinc-800 px-3 py-2 text-left text-ui-dense text-zinc-200 transition-colors hover:text-zinc-100"
                >
                    <FileText className="h-3.5 w-3.5 shrink-0 text-zinc-400" aria-hidden="true" />
                    <span className="min-w-0 truncate">{summary.preview}</span>
                    <span className="shrink-0 font-figure text-ui-xs text-zinc-500">| {summary.lineCount} lines</span>
                </button>
                {!answerStreaming && (
                    <div className={`mt-1 flex items-center justify-end gap-0.5 ${ACTIONS_ON_HOVER}`}>
                        <PromptActions {...actions} />
                    </div>
                )}
            </div>
        );
    }

    return (
        <div className="user-bubble-measure flex max-w-[78%] flex-col items-end">
            <p className={`min-w-0 rounded-bubble bg-zinc-800 px-4 py-2.5 text-ui-base leading-relaxed text-zinc-100 ${summary.collapsible ? 'whitespace-pre-wrap' : ''}`}>
                {text}
            </p>
            {(!answerStreaming || summary.collapsible) && (
                <div className={`mt-1 flex items-center justify-end gap-1 ${ACTIONS_ON_HOVER}`}>
                    {summary.collapsible && (
                        <button
                            type="button"
                            data-testid="collapse-prompt-btn"
                            onClick={() => setExpanded(false)}
                            className="inline-flex h-6 items-center rounded-control px-1.5 text-ui-2xs text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200"
                        >
                            Collapse · {summary.lineCount} lines
                        </button>
                    )}
                    {!answerStreaming && <PromptActions {...actions} />}
                </div>
            )}
        </div>
    );
};

export const UserRow: React.FC<{
    entry: LiveEntry;
    /** The answer to this message, or a later one, is still arriving. */
    answerStreaming: boolean;
    sessionId?: string;
    act: TranscriptRowActions;
}> = ({ entry: e, answerStreaming, sessionId, act }) => {
    const retry = () => void act.send('', e.id);
    return (
        <div className="group/user flex flex-col items-end gap-1.5">
            {e.image && (
                <div className="flex flex-col items-end gap-1">
                    <AttachmentImage src={e.image} />
                    {!answerStreaming && (
                        <div className="flex items-center justify-end gap-0.5 opacity-60 transition-opacity group-hover/user:opacity-100 focus-within:opacity-100">
                            <RetryChip onRetry={retry} />
                        </div>
                    )}
                </div>
            )}
            {!e.image && e.imageOmitted && (
                <div
                    data-testid="chat-image-omitted"
                    className="rounded-control border border-hairline bg-surface-panel/50 px-2.5 py-1.5 text-ui-dense text-zinc-500"
                >
                    image not backed up ({e.imageOmitted.mime}, {Math.max(1, Math.round(e.imageOmitted.bytes / 1024))} KB)
                </div>
            )}
            {e.text && e.text !== '(chart screenshot)' && (
                <PromptBubble
                    text={e.text}
                    answerStreaming={answerStreaming}
                    onRetry={retry}
                    onRewind={sessionId ? () => {
                        stageTurnRevert(sessionId, e.id, e.text);
                        act.setDraftText?.(e.text);
                    } : undefined}
                />
            )}
        </div>
    );
};
