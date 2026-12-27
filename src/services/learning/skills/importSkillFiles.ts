/**
 * Adds skills from files that the trader picks, or from ones that August downloaded.
 *
 * A folder with a `SKILL.md` becomes one skill with its extra files. Any other file becomes a skill of its own. The text is
 * scanned first and stored as the author wrote it. Only text can be stored, so pictures and programs are refused.
 */

import { getActiveUsername } from '../../../utils/activeUser';
import { scanSkillText } from '../../../utils/skillFrontmatter';
import { importSkillToLibrary } from './importSkill';

export interface SkillFileRead {
    name: string;
    content?: string;
    error?: string;
    /** The path with the picked folder, such as `my-skill/references/checklist.md`. */
    relPath?: string;
}

export type ReadableSkillFile = SkillFileRead & { content: string };

export interface SkillImportResult {
    /** Paths in the library. */
    imported: string[];
    /** Files that are already in the library. */
    skipped: string[];
    failed: Array<{ name: string; reason: string }>;
}

const errorText = (e: unknown): string => e instanceof Error ? e.message : String(e);

/** A zero byte or a replacement character means that the file was never text, whatever its name says. */
export const looksBinary = (text: string): boolean => text.includes('\u0000') || text.includes('\uFFFD');

const partsOf = (file: SkillFileRead): string[] => file.relPath ? file.relPath.split(/[/\\]/).filter(Boolean) : [file.name];

interface SkillFolder {
    head: ReadableSkillFile;
    name: string;
    /** All files below it, with their paths inside the folder. */
    support: Array<{ path: string; file: ReadableSkillFile }>;
}

const findFolders = (files: ReadableSkillFile[]): SkillFolder[] => files.flatMap((head): SkillFolder[] => {
    const parts = partsOf(head);
    if (parts.length < 2 || parts[parts.length - 1].toLowerCase() !== 'skill.md') return [];
    const folder = parts.slice(0, -1);
    const isInside = (file: ReadableSkillFile): boolean => {
        const own = partsOf(file);
        return file !== head && own.length > folder.length && folder.every((part, i) => part.toLowerCase() === own[i].toLowerCase());
    };
    const support = files.filter(isInside).map(file => ({ path: partsOf(file).slice(folder.length).join('/'), file }));
    return [{ head, name: folder[folder.length - 1], support }];
});

/** Adds all files that it can. The result names every file that was left out, and why. */
export const importSkillFiles = async (files: ReadableSkillFile[]): Promise<SkillImportResult> => {
    const username = getActiveUsername();
    const result: SkillImportResult = { imported: [], skipped: [], failed: [] };
    const fail = (file: SkillFileRead, reason: string): void => { result.failed.push({ name: file.relPath ?? file.name, reason }); };

    const add = async (head: ReadableSkillFile, input: Omit<Parameters<typeof importSkillToLibrary>[0], 'content'>, onCopy: (reason: string) => void) => {
        try {
            const outcome = await importSkillToLibrary({ ...input, content: head.content }, username);
            if (outcome.ok) {
                result.imported.push(...outcome.importedPaths.map(path => `${outcome.slug}/${path}`));
                result.failed.push(...outcome.failures.map(reason => ({ name: outcome.slug, reason })));
            } else if (outcome.matches) onCopy(outcome.reason);
            else fail(head, outcome.reason);
        } catch (e) {
            fail(head, errorText(e));
        }
    };

    const folders = findFolders(files);
    for (const { head, name, support } of folders) {
        const findings = [head, ...support.map(s => s.file)].flatMap(f => scanSkillText(f.content).map(x => `${f.name}: ${x.what}`));
        if (findings.length > 0) {
            fail(head, `refused by the import scan: ${findings.join('; ')}`);
            continue;
        }
        const extra = support.map(({ path, file }) => ({ path, content: file.content }));
        await add(head, { name, slug: name, support: extra }, reason => fail(head, reason));
    }

    const inFolder = new Set(folders.flatMap(f => [f.head, ...f.support.map(s => s.file)]));
    for (const file of files.filter(f => !inFolder.has(f))) {
        const findings = scanSkillText(file.content);
        if (findings.length > 0) {
            result.failed.push({ name: file.name, reason: `refused by the import scan: ${findings.map(f => f.what).join('; ')}` });
            continue;
        }
        await add(file, { name: file.name.replace(/\.md$/i, '') }, () => result.skipped.push(file.relPath ?? file.name));
    }
    return result;
};

const readText = (file: File): Promise<string> => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
        if (typeof reader.result !== 'string') reject(new Error('File is not readable as text'));
        else if (looksBinary(reader.result)) reject(new Error('The file is not text — binary assets are not supported by the notebook'));
        else resolve(reader.result);
    };
    reader.onerror = () => reject(reader.error ?? new Error(`Could not read ${file.name}`));
    reader.onabort = () => reject(new Error(`Reading ${file.name} was cancelled`));
    reader.readAsText(file);
});

/** Reads the picked files. One that cannot be read carries an `error`, and the others are still read. */
export const readSkillFiles = (files: FileList | File[]): Promise<SkillFileRead[]> => Promise.all(
    Array.from(files).map(async (file): Promise<SkillFileRead> => {
        const place = { name: file.name, ...(file.webkitRelativePath ? { relPath: file.webkitRelativePath } : {}) };
        try {
            return { ...place, content: await readText(file) };
        } catch (e) {
            return { ...place, error: errorText(e) };
        }
    }),
);
