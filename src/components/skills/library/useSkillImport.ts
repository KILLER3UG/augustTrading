import { useState } from 'react';
import { fetchSkillFromUrl } from '../../../services/learning/skills/downloadSkill';
import { importSkillFiles, readSkillFiles, type SkillFileRead, type SkillImportResult } from '../../../services/learning/skills/importSkillFiles';
import { errorText, type LibraryNote } from './libraryText';

export interface SkillImport {
    url: string;
    setUrl: (url: string) => void;
    fetching: boolean;
    fetchFromUrl: () => Promise<void>;
    importFiles: (files: FileList | null) => Promise<void>;
}

/** Brings skills in from a web address or from files. The note afterwards names what was skipped or refused. */
export const useSkillImport = (setNote: (note: LibraryNote) => void, refresh: () => void): SkillImport => {
    const [url, setUrl] = useState('');
    const [fetching, setFetching] = useState(false);

    const reportImport = (result: SkillImportResult): void => {
        const failed = result.failed.map(f => `${f.name}: ${f.reason}`).join('; ');
        setNote({
            kind: result.failed.length ? 'error' : 'ok',
            text: `${result.imported.length} imported${result.imported.length ? ` (${result.imported.join(', ')})` : ''}${result.skipped.length ? `, ${result.skipped.length} skipped (${result.skipped.join(', ')})` : ''}${failed ? ` — ${failed}` : ''}.`,
        });
    };

    const fetchFromUrl = async (): Promise<void> => {
        const target = url.trim();
        if (!target) return;
        setFetching(true);
        try {
            const fetched = await fetchSkillFromUrl(target);
            if (fetched.error || !fetched.files || fetched.files.length === 0) {
                setNote({ kind: 'error', text: fetched.error || 'That URL did not return a SKILL.md.' });
                return;
            }
            const result = await importSkillFiles(fetched.files);
            result.failed.push(...(fetched.refused ?? []).map(r => ({ name: r.path, reason: r.reason })));
            reportImport(result);
            if (result.failed.length === 0) setUrl('');
            refresh();
        } catch (err) {
            setNote({ kind: 'error', text: `Could not fetch or import the skill: ${errorText(err)}` });
        } finally {
            setFetching(false);
        }
    };

    const importFiles = async (files: FileList | null): Promise<void> => {
        if (!files || files.length === 0) return;
        try {
            const read = await readSkillFiles(files);
            const readable = read.filter((f): f is SkillFileRead & { content: string } => typeof f.content === 'string' && !f.error);
            const result = await importSkillFiles(readable);
            result.failed.push(...read
                .filter(f => f.error || typeof f.content !== 'string')
                .map(f => ({ name: f.relPath ?? f.name, reason: f.error || 'File is not readable as text' })));
            reportImport(result);
            refresh();
        } catch (err) {
            setNote({ kind: 'error', text: `Could not import the files: ${errorText(err)}` });
        }
    };

    return { url, setUrl, fetching, fetchFromUrl, importFiles };
};
