/**
 * The skill library. A skill is a folder with SKILL.md and perhaps more files. Editing here and `skill_write` by a model
 * both save through `writeSkillFile`, which refuses to overwrite a newer version.
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { subscribeMemoryFilesChanged } from '../../services/learning/notebook/saveNotebook';
import { listSkillFiles, type SkillFile } from '../../services/learning/skills/skillFiles';
import { getCachedSkillMetaMap, primeSkillMetaCache, type SkillMeta } from '../../services/learning/skills/skillStatus';
import { deleteSkillFile } from '../../services/learning/skills/writeSkill';
import type { ProviderConfig } from '../../types/provider';
import { DONE, TONE } from '../../utils/runStatus';
import type { LibraryNote } from './library/libraryText';
import { SkillCatalog } from './library/SkillCatalog';
import { FIRST_VIEW, SkillDetail, type DetailView } from './library/SkillDetail';
import { SkillEditor } from './library/SkillEditor';
import { useSkillEditor } from './library/useSkillEditor';
import { useSkillFormatting } from './library/useSkillFormatting';
import { useSkillImport } from './library/useSkillImport';

interface SkillLibraryProps {
    /** Open this skill on mount (a deep link or a search result). */
    initialSlug?: string | null;
    /** Configured providers, for the format-with-model resolution. */
    providers?: ProviderConfig[];
    /** The model that brings a skill into the format, as `provider::model`: the one from the composer. */
    formatModel?: string;
}

export const SkillLibrary: React.FC<SkillLibraryProps> = ({
    initialSlug, providers = [], formatModel = '',
}) => {
    const [skills, setSkills] = useState<SkillFile[]>(() => listSkillFiles());
    const [metaMap, setMetaMap] = useState<Record<string, SkillMeta>>(() => getCachedSkillMetaMap());
    const [selected, setSelected] = useState<string | null>(initialSlug ?? null);
    const [view, setView] = useState<DetailView>(FIRST_VIEW);
    const [query, setQuery] = useState('');
    const [armed, setArmed] = useState<string | null>(null);
    const [note, setNote] = useState<LibraryNote>(null);

    const refresh = useCallback(() => {
        setSkills(listSkillFiles());
        setMetaMap(getCachedSkillMetaMap());
    }, []);

    useEffect(() => {
        refresh();
        void primeSkillMetaCache().then(() => setMetaMap(getCachedSkillMetaMap()));
        return subscribeMemoryFilesChanged(() => refresh());
    }, [refresh]);

    const current = useMemo(
        () => skills.find(s => s.slug === selected) ?? null,
        [skills, selected],
    );

    const editor = useSkillEditor(setNote, slug => {
        refresh();
        setSelected(slug);
        setView(FIRST_VIEW);
    });
    const { draft, close: closeEditor } = editor;
    const format = useSkillFormatting(current, providers, formatModel, setNote, refresh);
    const skillImport = useSkillImport(setNote, refresh);

    useEffect(() => {
        if (initialSlug) {
            setSelected(initialSlug);
            closeEditor();
        }
        // Only a new link moves the page. `closeEditor` is new on every draw, so it stays off the list.
    }, [initialSlug]);

    const choose = (slug: string | null): void => {
        setSelected(slug);
        closeEditor();
        setNote(null);
        setView(FIRST_VIEW);
        setArmed(null);
    };

    const removeSlug = async (slug: string): Promise<void> => {
        const result = await deleteSkillFile(slug);
        if (result.error) {
            setNote({ kind: 'error', text: result.error });
            return;
        }
        setNote({ kind: 'ok', text: `Deleted ${result.removed.length} file${result.removed.length === 1 ? '' : 's'}.` });
        setArmed(null);
        if (selected === slug) choose(null);
        refresh();
    };

    const remove = async (): Promise<void> => {
        if (!current) return;
        if (!window.confirm(`Delete "${current.name}" and its bundled files? This cannot be undone.`)) return;
        await removeSlug(current.slug);
    };

    return (
        <div className="flex h-full min-h-0 flex-col gap-3" data-testid="skill-library">
            {draft ? (
                <SkillEditor draft={draft} editor={editor} onCancel={() => { closeEditor(); setNote(null); }} />
            ) : current ? (
                <SkillDetail
                    skill={current}
                    view={view}
                    onView={change => setView(v => ({ ...v, ...change }))}
                    format={format}
                    onBack={() => choose(null)}
                    onEdit={() => editor.startEdit(current)}
                    onDelete={() => { void remove(); }}
                />
            ) : (
                <SkillCatalog
                    skills={skills}
                    metaMap={metaMap}
                    query={query}
                    setQuery={setQuery}
                    skillImport={skillImport}
                    onNew={() => { editor.startNew(); setSelected(null); setNote(null); }}
                    onOpen={choose}
                    armed={armed}
                    setArmed={setArmed}
                    onDelete={removeSlug}
                />
            )}
            {note && (
                <p
                    role={note.kind === 'error' ? 'alert' : 'status'}
                    className={`shrink-0 rounded-control border px-3 py-2 text-ui-dense ${note.kind === 'error' ? `${TONE.negative.border} ${TONE.negative.surface} ${TONE.negative.ink}` : `${DONE.border} ${DONE.surface} ${DONE.ink}`}`}
                >
                    {note.text}
                </p>
            )}
        </div>
    );
};

export default SkillLibrary;
