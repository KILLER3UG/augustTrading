/** Lists of what is in the notebook, for the model to read. Private and deleted notes are never listed. */

import type { MemoryFile, MemoryFolder } from '../../../types';
import { isHiddenNote } from '../hiddenNote';
import { enabledFiles, findFileInFolder, findFolderByName, getMemoryFiles, uid } from './notebookState';

const INDEX_FILE = 'index.md';
export const SUGGESTIONS_FILE_NAME = 'suggestions.md';
/** Not useful to the model: this list itself, a long summary for the trader, advice for the trader, and removed notes. */
const UNLISTED_FILES = new Set(['pattern-memory.md', SUGGESTIONS_FILE_NAME, INDEX_FILE, 'memory-history.md']);
const MAX_TOPICS = 24;

/** The files a model may be told about. */
export const listedFiles = (): MemoryFile[] =>
    enabledFiles().filter(f => !UNLISTED_FILES.has(f.name.toLowerCase()) && !isHiddenNote(f.content));

/** The first heading, or else the first line of text. */
const fileBlurb = (content: string, max: number): string => {
    const text = content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
    const blurb = text.match(/^#\s+(.+)$/m)?.[1]?.trim()
        || text.split('\n').map(l => l.trim()).find(l => l.length > 8 && !l.startsWith('>') && !l.startsWith('---'))
        || '';
    return blurb.replace(/\s+/g, ' ').slice(0, max);
};

const sortedFolders = (): MemoryFolder[] => [...getMemoryFiles().folders].sort((a, b) => a.order - b.order);
const filesIn = (files: readonly MemoryFile[], folder: MemoryFolder): MemoryFile[] =>
    files.filter(f => f.folderId === folder.id).sort((a, b) => a.name.localeCompare(b.name));

/** What a note is about, from its folder, its header and its name. */
const topicsOf = (file: MemoryFile, folderName: string): string[] => {
    const field = (name: string): string => file.content.match(new RegExp(`^${name}:\\s*(.+)$`, 'mi'))?.[1]?.trim() ?? '';
    const coin = field('coin');
    return [
        folderName === 'trader-diary' ? file.name.replace(/\.md$/i, '').toUpperCase().trim() : '',
        coin && `${coin.toUpperCase().replace(/USDT?$/, '')}USDT`,
        field('direction'),
        field('family'),
        field('regime'),
        /ranging/i.test(file.name) ? 'ranging' : '',
        /sweep|liquidity/i.test(file.name) ? 'sweep' : '',
    ].filter(Boolean);
};

/** Which files belong to a topic, as lines of text. */
const topicLines = (files: readonly MemoryFile[]): string[] => {
    const folderNames = new Map(getMemoryFiles().folders.map(f => [f.id, f.name]));
    const paths = new Map<string, Set<string>>();
    for (const file of files) {
        const folderName = folderNames.get(file.folderId) ?? 'misc';
        for (const topic of topicsOf(file, folderName)) {
            paths.set(topic, (paths.get(topic) ?? new Set()).add(`${folderName}/${file.name}`));
        }
    }
    return [...paths]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .slice(0, MAX_TOPICS)
        .map(([topic, files_]) => `- **${topic}** → ${[...files_].join(', ')}`);
};

const topicSection = (files: readonly MemoryFile[]): string[] => {
    const lines = topicLines(files);
    return lines.length > 0 ? ['', '**Graph** (topic → files):', ...lines] : [];
};

/** The map of the notebook that goes into prompts. Empty when there is nothing to list. */
export const buildNotebookMapMarkdown = (): string => {
    const files = listedFiles();
    if (files.length === 0) return '';
    return [
        '**NOTEBOOK MAP** — you already have a trader notebook. This is the index; matching files are quoted below.',
        '',
        '| File | About |',
        '| --- | --- |',
        ...sortedFolders().flatMap(folder =>
            filesIn(files, folder).map(f => `| ${folder.name}/${f.path ?? f.name} | ${fileBlurb(f.content, 72)} |`)),
        ...topicSection(files),
    ].join('\n');
};

/** Every file with its size and first line. The model reads this before it writes, to pick an existing file or a new one. */
export const getMemoryFilesIndex = (): string => {
    const { files } = getMemoryFiles();
    if (files.length === 0) return '(empty notebook — no files yet)';
    const visible = files.filter(f => !isHiddenNote(f.content));
    return [
        ...sortedFolders().flatMap(folder => {
            const inFolder = filesIn(visible, folder);
            return inFolder.length === 0 ? [] : [
                `📁 ${folder.name}/`,
                ...inFolder.map(f => {
                    const blurb = fileBlurb(f.content, 120);
                    return `   📄 ${f.name} (${f.content.length} chars)${blurb ? ` — ${blurb}` : ''}`;
                }),
            ];
        }),
        ...topicSection(listedFiles()),
    ].join('\n');
};

/** Updates `profile/index.md`, the same map as a file. Runs before every save. */
export const updateIndexFile = (): void => {
    const notebook = getMemoryFiles();
    const profile = findFolderByName('profile');
    if (!profile) return;
    const existing = findFileInFolder(profile.id, INDEX_FILE);
    const map = buildNotebookMapMarkdown();
    if (!map) {
        if (existing) notebook.files.splice(notebook.files.indexOf(existing), 1);
        return;
    }
    const content = `# Notebook index

Auto-maintained map of this trader notebook. Readable markdown — every analysis also gets a compact copy so new conversations are not a blank slate.

${map}
`;
    if (existing?.content === content) return;
    const now = Date.now();
    const fields = { content, enabled: true, autoManaged: true, updatedAt: now };
    if (existing) notebook.files[notebook.files.indexOf(existing)] = { ...existing, ...fields };
    else notebook.files.push({ id: uid(), folderId: profile.id, name: INDEX_FILE, content, enabled: true, autoManaged: true, createdAt: now, updatedAt: now });
};
