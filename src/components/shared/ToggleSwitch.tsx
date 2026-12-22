import React from 'react';

interface ToggleSwitchProps {
    checked: boolean;
    onChange: () => void;
    label?: string;
    disabled?: boolean;
    testId?: string;
}

/**
 * ToggleSwitch — the app's single toggle primitive. Settings previously had
 * five visually different toggle implementations (button-pill, checkbox,
 * CSS-only, inline-styled); this is the one they all delegate to.
 */
export const ToggleSwitch: React.FC<ToggleSwitchProps> = ({ checked, onChange, label = 'Toggle setting', disabled = false, testId }) => (
    <button
        type="button"
        onClick={onChange}
        role="switch"
        aria-checked={checked}
        aria-label={label}
        disabled={disabled}
        data-testid={testId}
        className={`w-11 h-6 shrink-0 flex items-center rounded-full p-1 transition-colors duration-[150ms] ease-[var(--ease-snappy)] ${
            disabled ? 'opacity-50 cursor-not-allowed' : ''
        } ${checked ? 'bg-zinc-100' : 'bg-zinc-700'}`}
    >
        <div
            className={`w-4 h-4 rounded-full transform transition-transform duration-[150ms] ease-[var(--ease-snappy)] ${
                checked ? 'translate-x-5 bg-surface-page' : 'translate-x-0 bg-zinc-300'
            }`}
        />
    </button>
);

export default ToggleSwitch;
