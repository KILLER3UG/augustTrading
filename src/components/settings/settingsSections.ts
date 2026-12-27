/** The sections of Settings. In a file of its own, so that the app can check a name without loading all of Settings. */
export const SETTINGS_SECTIONS = ['profile', 'general', 'models', 'journal', 'instructions', 'memory', 'actions', 'prompts', 'strategies', 'learn', 'skills', 'paper'] as const;
export type SettingsTab = typeof SETTINGS_SECTIONS[number];

export const isSettingsSection = (value: unknown): value is SettingsTab =>
    typeof value === 'string' && (SETTINGS_SECTIONS as readonly string[]).includes(value);

/** Changes the section. A parent that controls it must be told, and the own state follows in any case. */
export const routeSettingsTab = <T,>(
    id: T,
    onSectionChange: ((tab: T) => void) | undefined,
    setInternal: (tab: T) => void,
): void => {
    onSectionChange?.(id);
    setInternal(id);
};
