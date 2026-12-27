/**
 * Opens a skill in the library from anywhere. The library may not be open yet, so its name is sent and also kept until
 * the library picks it up.
 */

let pendingSkillOpen: string | null = null;

/** Open a skill's card. Safe to call whether or not the Studio is mounted. */
export const openSkillCard = (slug: string): void => {
    pendingSkillOpen = slug;
    window.dispatchEvent(new CustomEvent('august:open-skill', { detail: { slug } }));
};

/** Opens the skills page without choosing one. */
export const openSkillsHome = (): void => {
    window.dispatchEvent(new CustomEvent('august:open-skill', { detail: {} }));
};

/** Take (and clear) the slug a tap set before the Studio existed. */
export const consumePendingSkillOpen = (): string | null => {
    const v = pendingSkillOpen;
    pendingSkillOpen = null;
    return v;
};
