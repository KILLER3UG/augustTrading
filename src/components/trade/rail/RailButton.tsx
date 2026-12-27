import React from 'react';

interface RailButtonProps {
    title?: string;
    ariaLabel?: string;
    active?: boolean;
    disabled?: boolean;
    role?: React.AriaRole;
    ariaChecked?: boolean;
    ariaExpanded?: boolean;
    testId?: string;
    className?: string;
    onClick: (ev: React.MouseEvent<HTMLButtonElement>) => void;
    onContextMenu?: (ev: React.MouseEvent<HTMLButtonElement>) => void;
    children: React.ReactNode;
}

export const RailButton: React.FC<RailButtonProps> = ({
    title,
    ariaLabel,
    active = false,
    disabled = false,
    role,
    ariaChecked,
    ariaExpanded,
    testId,
    className,
    onClick,
    onContextMenu,
    children,
}) => (
    <button
        type="button"
        role={role}
        title={title}
        aria-label={ariaLabel ?? title}
        aria-pressed={role ? undefined : active}
        aria-checked={ariaChecked}
        aria-expanded={ariaExpanded}
        disabled={disabled}
        data-testid={testId}
        onClick={onClick}
        onContextMenu={onContextMenu}
        className={className ?? `relative flex h-7 w-7 shrink-0 items-center justify-center rounded-control transition-colors ${
            active
                ? 'bg-white/[0.10] text-zinc-100'
                : 'text-zinc-500 hover:bg-white/[0.05] hover:text-zinc-200 disabled:opacity-30 disabled:hover:bg-transparent'
        }`}
    >
        {children}
    </button>
);
