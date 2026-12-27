/** Adds the skills that ship with August to the trader's library, each one once. One that the trader deletes stays deleted. */

import { getPreference, setPreference } from '../infrastructure/PreferencesService';
import { getSkill } from './skills/skillFiles';
import { parseSkillMarkdown } from './skills/skillMarkdown';
import { writeSkillFile } from './skills/writeSkill';

interface BundledSkillEntry {
    slug: string;
    content: string;
}

/** The build puts the `skills/` folder of the repository here. Tests run without it. */
const getBundledSkills = (): readonly BundledSkillEntry[] =>
    typeof __AUGUST_BUNDLED_SKILLS__ !== 'undefined' && Array.isArray(__AUGUST_BUNDLED_SKILLS__) ? __AUGUST_BUNDLED_SKILLS__ : [];

/** The slugs that were added before. */
const readAdded = async (key: string): Promise<Set<string>> => {
    try {
        const slugs: unknown = JSON.parse(await getPreference(key) || '[]');
        return new Set(Array.isArray(slugs) ? slugs.filter((s): s is string => typeof s === 'string') : []);
    } catch {
        return new Set();
    }
};

/** Returns the slugs that were added now. */
export const seedBundledSkills = async (username: string, skills: readonly BundledSkillEntry[] = getBundledSkills()): Promise<string[]> => {
    if (!username || skills.length === 0) return [];
    const key = `bundled_skills_seeded_v1_${username}`;
    const added = await readAdded(key);
    const newSlugs: string[] = [];
    for (const { slug: rawSlug, content } of skills) {
        const slug = String(rawSlug || '').trim();
        if (!slug || added.has(slug)) continue;
        added.add(slug);
        const parsed = getSkill(slug) ? null : parseSkillMarkdown(content);
        if (!parsed?.name || !parsed.description || !parsed.body) continue;
        try {
            const { name, description, body } = parsed;
            const saved = await writeSkillFile({ slug, name, description, body }, username);
            if (saved.ok) newSlugs.push(slug);
        } catch { /* August must still start */ }
    }
    try {
        await setPreference(key, JSON.stringify([...added]));
    } catch { /* the next start tries again, and finds the skills in the library */ }
    return newSlugs;
};
