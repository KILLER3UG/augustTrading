/**
 * Skill deep link — the small live half of what used to be
 * `SkillCitationChips`.
 *
 * Tapping a skill anywhere (the provenance strip, a card) has to open that
 * skill's document in the library. The library may not be mounted yet when the
 * tap lands — opening it is what mounts it — so the slug is parked here as
 * well as broadcast, and the library surface consumes it on mount.
 *
 */

let pendingSkillOpen: string | null = null;

/** Open a skill's card. Safe to call whether or not the Studio is mounted. */
export const openSkillCard = (slug: string): void => {
    pendingSkillOpen = slug;
    window.dispatchEvent(new CustomEvent('august:open-skill', { detail: { slug } }));
};

/** Open the ONE Skills home (Learning → Skills) without picking a skill.
 *  Every "Skills" entry point routes here, so there is one place called
 *  Skills, not a second inspector beside it. */
export const openSkillsHome = (): void => {
    window.dispatchEvent(new CustomEvent('august:open-skill', { detail: {} }));
};

/** Take (and clear) the slug a tap set before the Studio existed. */
export const consumePendingSkillOpen = (): string | null => {
    const v = pendingSkillOpen;
    pendingSkillOpen = null;
    return v;
};
