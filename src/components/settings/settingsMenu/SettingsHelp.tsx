import React from 'react';
import { Info } from '../../shared/Icons';

/** The small window behind the question mark. */
export const SettingsHelp: React.FC = () => (
    <div
        role="dialog"
        aria-label="Settings help"
        data-testid="settings-help-panel"
        className="motion-pop absolute right-0 top-full z-20 mt-2 w-72 rounded-bubble border border-hairline bg-surface-panel p-4 shadow-elevated"
    >
        <p className="text-ui-sm font-semibold text-zinc-100">Settings help</p>
        <p className="mt-1.5 text-ui-dense leading-relaxed text-zinc-500">
            Search finds a control by name and jumps to it. Back and forward walk the pages
            you visited in this window.
        </p>
        <dl className="mt-3 space-y-1.5 text-ui-dense">
            {[
                ['Ctrl/⌘ + ,', 'Open settings'],
                ['Esc', 'Close settings'],
                ['Ctrl/⌘ + K', 'New chat'],
                ['Ctrl/⌘ + B', 'Hide conversation'],
            ].map(([key, action]) => (
                <div key={key} className="flex items-center justify-between gap-2">
                    <dt className="font-figure text-ui-2xs text-zinc-400">{key}</dt>
                    <dd className="text-zinc-500">{action}</dd>
                </div>
            ))}
        </dl>
        <p className="mt-3 flex items-start gap-1.5 text-ui-2xs leading-relaxed text-zinc-600">
            <Info className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" />
            August is local-first. No account, subscription or order placement lives here.
        </p>
    </div>
);
