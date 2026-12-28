import React from 'react';
import { SectionLabel } from '../../ui/SectionLabel';

export const inputCls =
    'w-full rounded-control border border-hairline bg-surface-page px-3 py-2 font-mono text-ui-dense text-zinc-100 ' +
    'placeholder-zinc-600 transition-colors focus:border-zinc-500 focus:outline-none';

export const selectTriggerCls =
    'w-full rounded-control border border-hairline bg-surface-page px-3 py-2 text-ui-dense text-zinc-100 ' +
    'transition-colors hover:border-zinc-700 focus:border-zinc-500 focus:outline-none';

export const Field: React.FC<{
    label: React.ReactNode;
    htmlFor?: string;
    className?: string;
    children: React.ReactNode;
}> = ({ label, htmlFor, className, children }) => (
    <div className={className}>
        <SectionLabel as="label" htmlFor={htmlFor} className="mb-1 block font-medium">
            {label}
        </SectionLabel>
        {children}
    </div>
);
