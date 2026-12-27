/**
 * Downloads a skill from a web address: the `SKILL.md`, and the extra files beside it that its text names.
 *
 * Only `https` addresses are loaded, and an extra file must be on the same server, below the folder of the `SKILL.md`. Nothing
 * that is downloaded is ever run. The result goes through `importSkillFiles`, like a folder that the trader picks.
 */

import { fetchFollowingSafeRedirects } from '../../../../shared/providerRequestPolicy.cjs';
import { SKILL_SUPPORT_REF_MAX, resolveSiblingUrl, skillSupportRefs } from '../../../utils/skillFrontmatter';
import { slugifyName } from '../notebook/notebookState';
import { looksBinary, type ReadableSkillFile } from './importSkillFiles';

export const HEAD_TIMEOUT_MS = 15_000;
const HEAD_MAX_CHARS = 400_000;
/** For all extra files together. They load at the same time. */
const EXTRA_FILES_TIMEOUT_MS = 20_000;
export const EXTRA_FILE_MAX_CHARS = 200_000;
const ALL_FILES_MAX_CHARS = 600_000;

interface SkillDownload {
    /** The `SKILL.md` first. Missing when it could not be loaded. */
    files?: ReadableSkillFile[];
    /** Extra files that were not loaded, and why. */
    refused?: Array<{ path: string; reason: string }>;
    error?: string;
}

export const fetchFailure = (e: unknown, timeoutText: string): string => {
    if (!(e instanceof Error)) return String(e);
    return e.name === 'TimeoutError' || e.name === 'AbortError' ? timeoutText : e.message;
};

/** Reads an answer up to a limit, and then stops the download. Otherwise a huge file could fill the memory. */
export const readTextCapped = async (res: Response, maxChars: number): Promise<{ text: string; over: boolean }> => {
    const cut = (text: string) => ({ text: text.slice(0, maxChars), over: text.length > maxChars });
    if (!res.body || typeof res.body.getReader !== 'function') return cut(await res.text());
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let text = '';
    try {
        while (text.length <= maxChars) {
            const { done, value } = await reader.read();
            if (done) return { text: text + decoder.decode(), over: false };
            text += decoder.decode(value, { stream: true });
        }
        return cut(text);
    } finally {
        try { await reader.cancel(); } catch { /* it is already closed */ }
    }
};

/** Checks each redirect too, so that a server cannot send August to an address inside the trader's own network. */
const load = (url: string, signal: AbortSignal): Promise<Response> =>
    fetchFollowingSafeRedirects((target: string, init: object) => fetch(target, init), url, { signal });

/** The skill's name: the folder of the `SKILL.md`, or the name of the file when it is in no folder. */
const folderOf = (head: URL): string => {
    const [folder, file] = ['', '', ...head.pathname.split('/').filter(Boolean)].slice(-2).map(part => decodeURIComponent(part));
    const stem = file.replace(/\.md$/i, '');
    return slugifyName(folder || (stem.toLowerCase() === 'skill' ? '' : stem)) || 'imported-skill';
};

const loadHead = async (url: URL): Promise<{ text: string } | { error: string }> => {
    try {
        const res = await load(url.toString(), AbortSignal.timeout(HEAD_TIMEOUT_MS));
        if (!res.ok) return { error: `the URL answered ${res.status}` };
        const { text, over } = await readTextCapped(res, HEAD_MAX_CHARS);
        if (over) return { error: `the URL returned more than ${HEAD_MAX_CHARS / 1000}kB of text — over the 400kB fetch cap` };
        if (looksBinary(text)) return { error: 'the URL is not text — a skill import stores markdown, and a binary body is never read' };
        return { text };
    } catch (e) {
        return { error: fetchFailure(e, `the fetch timed out after ${HEAD_TIMEOUT_MS / 1000}s`) };
    }
};

type ExtraFile = { path: string } & ({ text: string } | { reason: string });

const loadExtraFile = async (head: URL, path: string, signal: AbortSignal): Promise<ExtraFile> => {
    const target = resolveSiblingUrl(head, path);
    if (!target.ok) return { path, reason: target.reason };
    try {
        const res = await load(target.url, signal);
        if (!res.ok) return { path, reason: `the URL answered ${res.status}` };
        const { text, over } = await readTextCapped(res, EXTRA_FILE_MAX_CHARS);
        if (looksBinary(text)) return { path, reason: 'the file is not text — only text is storable in the notebook' };
        if (over) return { path, reason: `over the ${EXTRA_FILE_MAX_CHARS / 1000}kB per-file cap` };
        return { path, text };
    } catch (e) {
        return { path, reason: fetchFailure(e, `the fetch did not finish inside the ${EXTRA_FILES_TIMEOUT_MS / 1000}s batch window`) };
    }
};

export const fetchSkillFromUrl = async (rawUrl: string): Promise<SkillDownload> => {
    const address = rawUrl.trim();
    if (!/^https:\/\//i.test(address)) return { error: 'only https:// URLs are fetched' };
    let url: URL;
    try { url = new URL(address); } catch { return { error: 'that is not a URL' }; }
    const folder = folderOf(url);
    const head = await loadHead(url);
    if ('error' in head) return head;

    // Always named `SKILL.md` inside a folder, because that is how `importSkillFiles` knows a skill with extra files.
    const files: ReadableSkillFile[] = [{ name: 'SKILL.md', content: head.text, relPath: `${folder}/SKILL.md` }];
    const refused: NonNullable<SkillDownload['refused']> = [];
    const named = skillSupportRefs(head.text);
    if (named.length > SKILL_SUPPORT_REF_MAX) {
        refused.push({ path: '(the rest)', reason: `the body names more than ${SKILL_SUPPORT_REF_MAX} support files and only the first ${SKILL_SUPPORT_REF_MAX} are fetched` });
    }
    const signal = AbortSignal.timeout(EXTRA_FILES_TIMEOUT_MS);
    const extra = await Promise.all(named.slice(0, SKILL_SUPPORT_REF_MAX).map(path => loadExtraFile(url, path, signal)));

    // In the order of the text: what a skill names first, it most likely needs.
    let room = ALL_FILES_MAX_CHARS - head.text.length;
    for (const file of extra) {
        const { path } = file;
        if ('reason' in file) refused.push({ path, reason: file.reason });
        else if (file.text.length > room) refused.push({ path, reason: `the batch was already at its ${ALL_FILES_MAX_CHARS / 1000}kB cap` });
        else {
            room -= file.text.length;
            files.push({ name: path.split('/').pop() ?? path, content: file.text, relPath: `${folder}/${path}` });
        }
    }
    return { files, refused };
};
