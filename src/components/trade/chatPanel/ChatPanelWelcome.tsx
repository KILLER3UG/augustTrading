/** What an empty chat shows: a greeting and a few questions to start with. */

import React, { useMemo } from 'react';
import { setWorkspaceLayout } from '../../../utils/workspaceLayout';
import { baseOf } from '../../../utils/symbol';
import { Activity, Crosshair, History } from '../../shared/Icons';
import { WorkspaceGreeting, WorkspaceStarters } from '../WorkspaceHome';

/** The text on the button is exactly what is sent. */
const buildQuickPrompts = (
    symbol: string,
    interval: string,
): { text: string; Icon: React.FC<{ className?: string }> }[] => {
    const base = baseOf(symbol) || 'BTC';
    const tf = interval || '1h';
    return [
        { text: `Scan top USDT futures setups around ${base}`, Icon: Activity },
        { text: `Audit ${base} ${tf} structure & positioning`, Icon: Crosshair },
        { text: 'Review my recent Trade Log edge', Icon: History },
    ];
};

interface ChatPanelWelcomeProps {
    isChatFocus: boolean;
    /** The message box, which sits in the middle while a Chat page is empty. */
    composer: React.ReactNode;
    symbol: string;
    interval: string;
    ready: boolean;
    onSend: (text: string) => void;
    /** Put the text in the message box instead. */
    onDraft: (text: string) => void;
}

const ChatPanelWelcome: React.FC<ChatPanelWelcomeProps> = ({ isChatFocus, composer, symbol, interval, ready, onSend, onDraft }) => {
    const quickPrompts = useMemo(() => buildQuickPrompts(symbol, interval), [symbol, interval]);
    return (
        <div className={`flex flex-1 flex-col ${isChatFocus ? 'items-center justify-center gap-5 py-10' : 'justify-end gap-3'}`}>
            <WorkspaceGreeting compact={!isChatFocus} />
            {isChatFocus && <div className="w-full max-w-[740px] text-left">{composer}</div>}
            {isChatFocus && (
                <>
                    {/* With no model ready, the question goes in the message box. */}
                    <WorkspaceStarters onPick={text => {
                        if (ready) { onSend(text); return; }
                        onDraft(text);
                    }} />
                    <button
                        type="button"
                        data-testid="welcome-show-chart"
                        onClick={() => setWorkspaceLayout('desk')}
                        className="inline-flex h-6 items-center rounded-control px-2 text-ui-xs text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200"
                    >
                        Show chart
                    </button>
                </>
            )}
            {!isChatFocus && (
                <div
                    className="-mx-2 flex flex-col"
                    data-testid="dock-quick-prompts"
                >
                    {quickPrompts.map(({ text, Icon }) => (
                        <button key={text} type="button" disabled={!ready} aria-label={text} onClick={() => onSend(text)}
                            className="group inline-flex min-h-9 w-full items-center gap-2.5 rounded-control px-2 py-1.5 text-left text-ui-sm text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-100 disabled:text-zinc-600 disabled:hover:bg-transparent"
                        >
                            <Icon className="h-3.5 w-3.5 shrink-0 text-zinc-500 transition-colors group-hover:text-zinc-200 group-disabled:text-zinc-600" aria-hidden="true" />
                            <span className="min-w-0 flex-1">{text}</span>
                        </button>
                    ))}
                </div>
            )}
        </div>
    );
};

export default ChatPanelWelcome;
