/** Addresses like `skill://<slug>/references/table.md`, and the checks that keep a path inside its skill. */

const SKILL_URI_SCHEME = 'skill://';
/** How many of its extra files a model sees when it opens a skill. */
export const SKILL_FILES_SAMPLE_CAP = 10;

const isSafePart = (part: string): boolean => part !== '' && part !== '.' && part !== '..' && !/[/\\\0]/.test(part);

/** Whether a path stays inside the skill's folder. Parts are decoded first, so `%2e%2e` counts as `..`. */
export const isSafeSkillRelativePath = (path: string): boolean => {
    if (!path || /[\\\0?#]/.test(path) || /^[a-z][a-z0-9+.-]*:/i.test(path)) return false;
    try {
        return path.split('/').every(part => isSafePart(decodeURIComponent(part)));
    } catch {
        return false;
    }
};

export const formatSkillUri = (slug: string, file?: string): string => `${SKILL_URI_SCHEME}${slug}${file ? `/${file}` : ''}`;

/** The skill and file that an address points to, or null when it is not a safe skill address. */
export const parseSkillUri = (raw: string): { slug: string; file?: string; uri: string } | null => {
    if (!raw.startsWith(SKILL_URI_SCHEME)) return null;
    const [, slug, , file] = /^([^/]*)(\/([^]*))?$/.exec(raw.slice(SKILL_URI_SCHEME.length).replace(/\/+$/, '')) ?? [];
    if (!isSafePart(slug)) return null;
    if (file === undefined) return { slug, uri: formatSkillUri(slug) };
    return isSafeSkillRelativePath(file) ? { slug, file, uri: formatSkillUri(slug, file) } : null;
};

/** A skill's text with the addresses of some of its extra files, so that a model knows what else it can open. */
export const formatSkillModelOutput = ({ slug, name, body, companionFiles = [], sampleCap = SKILL_FILES_SAMPLE_CAP }: {
    slug: string;
    name: string;
    body: string;
    companionFiles?: readonly string[];
    sampleCap?: number;
}): string => {
    const files = companionFiles.filter(f => f !== 'SKILL.md' && isSafeSkillRelativePath(f)).sort().slice(0, sampleCap);
    return [
        `<skill_content name="${name}">`,
        `# Skill: ${name}`,
        '',
        body.trim(),
        '',
        `Base directory for this skill: ${formatSkillUri(slug)}`,
        'Relative paths in this skill (e.g., references/, templates/) are relative to this base directory.',
        ...(files.length > 0
            ? ['', '<skill_files>', ...files.map(f => `<file>${formatSkillUri(slug, f)}</file>`), '</skill_files>']
            : []),
        '</skill_content>',
    ].join('\n');
};

export interface RemoteSkillIndexEntry {
    name: string;
    version?: string;
    files: readonly string[];
}

export interface RemoteSkillPlan {
    name: string;
    version?: string;
    files: Array<{ relativePath: string; url: string }>;
}

/** The skills in a pack's `index.json` that can be loaded, with the address of each file. It leaves out the ones that are not safe. */
export const validateRemoteSkillIndex = (sourceBaseUrl: string, skills: readonly RemoteSkillIndexEntry[]): RemoteSkillPlan[] => {
    let base: URL;
    try {
        base = new URL(sourceBaseUrl.endsWith('/') ? sourceBaseUrl : `${sourceBaseUrl}/`);
    } catch {
        return [];
    }
    return skills.flatMap(({ name, version, files }): RemoteSkillPlan[] => {
        if (!isSafePart(name) || !files.includes('SKILL.md') || !files.every(isSafeSkillRelativePath)) return [];
        const folder = new URL(`${encodeURIComponent(name)}/`, base);
        const urls = files.map(file => new URL(file, folder));
        if (urls.some(url => url.origin !== base.origin)) return [];
        return [{ name, version, files: files.map((relativePath, i) => ({ relativePath, url: urls[i].href })) }];
    });
};
