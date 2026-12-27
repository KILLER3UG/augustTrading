// The parts that all settings pages are made of: section, card, row, button. Use these, so that the pages look the
// same. The search in Settings finds a row by `data-settings-row`.
import React from 'react';
import { toneClass, TONE } from '../../../utils/runStatus';

import { rovingKeyDown } from '../../shared/rovingKeys';
const SettingsGroup: React.FC<{
    title?: string;
    description?: string;
    children: React.ReactNode;
}> = ({ title, description, children }) => (
    <section className="pt-6 first:pt-0">
        {(title || description) && (
            <div className="mb-2">
                {title && (
                    <h4 className="font-figure text-ui-xs font-medium first-letter:uppercase text-zinc-500">{title}</h4>
                )}
                {description && <p className="mt-1 text-ui-sm leading-relaxed text-zinc-500">{description}</p>}
            </div>
        )}
        <div className="motion-list divide-y divide-dashed divide-hairline overflow-hidden rounded-card border border-hairline bg-surface-panel/40 px-4">
            {children}
        </div>
    </section>
);

const SettingsRow: React.FC<{
    icon?: React.ReactNode;
    title: string;
    description?: React.ReactNode;
    control?: React.ReactNode;
    /** For a control that needs the whole width; it goes below the label. */
    stacked?: boolean;
}> = ({ icon, title, description, control, stacked = false }) => (
    <div
        data-settings-row={title}
        className={`flex gap-4 py-3.5 transition-colors hover:bg-white/[0.02] ${
            stacked ? 'flex-col items-start' : 'items-center justify-between'
        }`}
    >
        <div className="flex min-w-0 flex-1 items-start gap-3">
            {icon && <span aria-hidden="true" className="mt-0.5 shrink-0 text-zinc-500">{icon}</span>}
            <div className="min-w-0">
                <div className="text-ui-sm font-medium text-zinc-100">{title}</div>
                {description && (
                    <div className="mt-1 text-ui-sm leading-relaxed text-zinc-500">{description}</div>
                )}
            </div>
        </div>
        {control && <div className={stacked ? 'w-full' : 'shrink-0'}>{control}</div>}
    </div>
);

const SettingsPageHeader: React.FC<{ title: string; description?: string; action?: React.ReactNode }> = ({ title, description, action }) => (
    <header className="mb-7 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
            <h3 className="text-ui-display font-semibold tracking-[-0.03em] text-zinc-100">{title}</h3>
            {description && <p className="mt-2 max-w-2xl text-ui-sm leading-relaxed text-zinc-500">{description}</p>}
        </div>
        {action && <div className="shrink-0">{action}</div>}
    </header>
);

/** The button in a row. `danger` (red) is only for deleting. */
const SettingsButton: React.FC<{
    onClick: () => void;
    children: React.ReactNode;
    tone?: 'default' | 'danger';
    disabled?: boolean;
    ariaLabel?: string;
    testId?: string;
}> = ({ onClick, children, tone = 'default', disabled = false, ariaLabel, testId }) => (
    <button
        type="button"
        onClick={onClick}
        disabled={disabled}
        aria-label={ariaLabel}
        data-testid={testId}
        className={`motion-press inline-flex items-center gap-1.5 rounded-control border px-3 py-1.5 text-ui-dense font-semibold transition-colors disabled:opacity-40 ${
            tone === 'danger'
                ? `${toneClass('negative', 'border')} ${toneClass('negative', 'surface')} ${toneClass('negative', 'softText')} ${TONE.negative.hoverStrongSurface} ${TONE.negative.hoverSoftText}`
                : 'border-hairline bg-zinc-800 text-zinc-300 hover:border-line hover:bg-zinc-700 hover:text-zinc-100'
        }`}
    >
        {children}
    </button>
);

/** A choice of two, at the right of a row. */
const SegmentedControl: React.FC<{
    value: string;
    options: Array<{ id: string; label: string; title?: string }>;
    onChange: (id: string) => void;
    ariaLabel: string;
}> = ({ value, options, onChange, ariaLabel }) => (
    <div role="radiogroup" onKeyDown={rovingKeyDown({ role: 'radio', activate: true })} aria-label={ariaLabel}
        className="flex items-center gap-0.5 rounded-full border border-hairline bg-zinc-800/70 p-0.5">
        {options.map(o => (
            <button
                key={o.id}
                type="button"
                role="radio"
                aria-checked={value === o.id} tabIndex={(value === o.id) ? 0 : -1}
                title={o.title}
                onClick={() => onChange(o.id)}
                className={`motion-press rounded-full px-2.5 py-1 text-ui-dense font-semibold transition-colors ${
                    value === o.id ? 'bg-zinc-700 text-zinc-100 ring-1 ring-white/[0.07]' : 'text-zinc-500 hover:text-zinc-300'
                }`}
            >
                {o.label}
            </button>
        ))}
    </div>
);

export { SettingsGroup, SettingsRow, SettingsPageHeader, SettingsButton, SegmentedControl };
