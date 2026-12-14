/**
 * The Settings sections — the one list. It lives apart from SettingsMenu so
 * the app entry can validate a requested section (`august:open-settings`)
 * without pulling the lazily loaded Settings modal into the entry chunk.
 */
export const SETTINGS_SECTIONS = ['profile', 'general', 'models', 'journal', 'instructions', 'memory', 'actions', 'prompts', 'strategies', 'learn', 'skills', 'paper'] as const;
export type SettingsTab = typeof SETTINGS_SECTIONS[number];

export const isSettingsSection = (value: unknown): value is SettingsTab =>
    typeof value === 'string' && (SETTINGS_SECTIONS as readonly string[]).includes(value);

/**
 * Every in-modal navigation (nav click, search jump, Back / Forward) lands
 * through here. A controlled host (`section` + `onSectionChange`) must hear
 * it, or the jump moved only the internal tab that `section ?? internal`
 * ignores — the search hit and the history arrows looked dead. The internal
 * tab always mirrors it, so an uncontrolled modal and a host that later
 * releases control both stay on the page the trader picked.
 */
export const routeSettingsTab = <T,>(
    id: T,
    onSectionChange: ((tab: T) => void) | undefined,
    setInternal: (tab: T) => void,
): void => {
    onSectionChange?.(id);
    setInternal(id);
};
