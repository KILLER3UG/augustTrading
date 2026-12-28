import React from 'react';

export const ROOM_COMPOSER_ID = 'group-room-composer';

interface RoomComposerProps {
    roomName: string;
    input: string;
    onChange: (input: string) => void;
    onSend: () => void;
    isRunning: boolean;
    onCancelRun?: () => void;
}

/** The field for a new thread. Its button stops the round while one is running. */
export const RoomComposer: React.FC<RoomComposerProps> = ({
    roomName, input, onChange, onSend, isRunning, onCancelRun,
}) => (
    <div className="border-t border-hairline px-4 py-3">
        <div className="mx-auto flex max-w-3xl items-center gap-2 rounded-bubble border border-hairline bg-surface-panel px-4 py-3 transition-colors focus-within:border-zinc-500">
            <input
                type="text"
                id={ROOM_COMPOSER_ID}
                value={input}
                onChange={e => onChange(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); onSend(); } }}
                placeholder={`New thread in ${roomName}… (@name to direct, @everyone for all)`}
                data-testid="group-composer"
                aria-label="New group thread"
                className="min-w-0 flex-1 bg-transparent text-ui-base text-zinc-100 placeholder-zinc-600"
            />
            {isRunning && onCancelRun ? (
                <button
                    type="button"
                    onClick={onCancelRun}
                    data-testid="composer-cancel"
                    className="shrink-0 rounded-control border border-line px-3 py-1.5 text-ui-sm font-bold text-zinc-200 hover:border-zinc-400 hover:bg-zinc-800"
                >
                    Stop
                </button>
            ) : (
                <button
                    type="button"
                    onClick={onSend}
                    disabled={!input.trim()}
                    data-testid="new-thread-button"
                    className="shrink-0 rounded-control bg-zinc-200 px-3 py-1.5 text-ui-sm font-bold text-zinc-900 hover:bg-white disabled:cursor-not-allowed disabled:opacity-40"
                >
                    New Thread
                </button>
            )}
        </div>
    </div>
);
