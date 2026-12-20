/**
 * skillUriCore — canonical `skill://<slug>/<file>` traversal-safe URI parser,
 * sampled `<skill_files>` companion manifest builder, and atomic staged remote
 * skill index validator (ported from OpenCode's `skill.ts` & `skill/discovery.ts`).
 */

export const SKILL_URI_SCHEME = 'skill://';
export const SKILL_FILES_SAMPLE_CAP = 10;

export function isSafeSkillSegment(segment: string): boolean {
    return (
        segment.length > 0
        && segment !== '.'
        && segment !== '..'
        && !segment.includes('/')
        && !segment.includes('\\')
        && !segment.includes('\0')
    );
}

export function isSafeSkillRelativePath(relPath: string): boolean {
    if (!relPath || relPath.includes('\\') || relPath.includes('\0') || relPath.includes('?') || relPath.includes('#')) {
        return false;
    }
    if (relPath.startsWith('/') || /^[A-Za-z]:/.test(relPath)) return false;
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(relPath)) return false;
    const parts = relPath.split('/');
    return parts.every(seg => {
        try {
            return isSafeSkillSegment(decodeURIComponent(seg));
        } catch {
            return false;
        }
    });
}

export function formatSkillUri(slug: string, relativeFile?: string): string {
    return relativeFile ? `${SKILL_URI_SCHEME}${slug}/${relativeFile}` : `${SKILL_URI_SCHEME}${slug}`;
}

export interface ParsedSkillAddress {
    readonly slug: string;
    readonly file?: string;
    readonly uri: string;
}

/** Parse a canonical `skill://<slug>` or `skill://<slug>/<relative-file>` URI. */
export function parseSkillUri(raw: string): ParsedSkillAddress | null {
    if (!raw.startsWith(SKILL_URI_SCHEME)) return null;
    const trimmed = raw.slice(SKILL_URI_SCHEME.length).replace(/\/+$/, '');
    const slash = trimmed.indexOf('/');
    const slug = slash === -1 ? trimmed : trimmed.slice(0, slash);
    if (!isSafeSkillSegment(slug)) return null;
    if (slash === -1) return { slug, uri: formatSkillUri(slug) };
    const file = trimmed.slice(slash + 1);
    if (!isSafeSkillRelativePath(file)) return null;
    return { slug, file, uri: formatSkillUri(slug, file) };
}

/**
 * Wrap a loaded skill body with its canonical base URI and a sampled manifest
 * of up to 10 companion files (`references/`, `templates/`, `assets/`) so the
 * model immediately knows what companions exist without an extra listing round.
 */
export function formatSkillModelOutput(params: {
    readonly slug: string;
    readonly name: string;
    readonly body: string;
    readonly companionFiles?: readonly string[];
    readonly sampleCap?: number;
}): string {
    const cap = params.sampleCap ?? SKILL_FILES_SAMPLE_CAP;
    const baseDir = formatSkillUri(params.slug);
    const sampled = [...(params.companionFiles ?? [])]
        .filter(f => f !== 'SKILL.md' && isSafeSkillRelativePath(f))
        .sort()
        .slice(0, cap)
        .map(f => formatSkillUri(params.slug, f));

    return [
        `<skill_content name="${params.name}">`,
        `# Skill: ${params.name}`,
        '',
        params.body.trim(),
        '',
        `Base directory for this skill: ${baseDir}`,
        'Relative paths in this skill (e.g., references/, templates/) are relative to this base directory.',
        ...(sampled.length > 0
            ? ['', '<skill_files>', ...sampled.map(f => `<file>${f}</file>`), '</skill_files>']
            : []),
        '</skill_content>',
    ].join('\n');
}

export interface RemoteSkillIndexEntry {
    readonly name: string;
    readonly version?: string;
    readonly files: readonly string[];
}

export interface ValidatedRemoteSkillPlan {
    readonly name: string;
    readonly version?: string;
    readonly files: ReadonlyArray<{ readonly relativePath: string; readonly url: string }>;
}

/**
 * Validate a remote skill pack `index.json` before atomic `.tmp` staging:
 * enforces safe slugs, safe relative file paths, required `SKILL.md`, and
 * strict same-origin URL containment (no cross-origin redirects/fetches).
 */
export function validateRemoteSkillIndex(
    sourceBaseUrl: string,
    skills: readonly RemoteSkillIndexEntry[],
): ValidatedRemoteSkillPlan[] {
    let baseUrl: URL;
    try {
        baseUrl = new URL(sourceBaseUrl.endsWith('/') ? sourceBaseUrl : `${sourceBaseUrl}/`);
    } catch {
        return [];
    }

    const plans: ValidatedRemoteSkillPlan[] = [];
    for (const sk of skills) {
        if (!isSafeSkillSegment(sk.name)) continue;
        if (!sk.files.includes('SKILL.md')) continue;
        const skillBase = new URL(`${encodeURIComponent(sk.name)}/`, baseUrl);
        const files: Array<{ relativePath: string; url: string }> = [];
        let allValid = true;
        for (const rel of sk.files) {
            if (!isSafeSkillRelativePath(rel)) {
                allValid = false;
                break;
            }
            let resolved: URL;
            try {
                resolved = new URL(rel, skillBase);
            } catch {
                allValid = false;
                break;
            }
            if (resolved.origin !== baseUrl.origin) {
                allValid = false;
                break;
            }
            files.push({ relativePath: rel, url: resolved.href });
        }
        if (allValid) plans.push({ name: sk.name, version: sk.version, files });
    }
    return plans;
}
