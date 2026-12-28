import React, { useMemo, useRef } from 'react';
import type { SkillFile } from '../../../services/learning/skills/skillFiles';
import type { SkillMeta } from '../../../services/learning/skills/skillStatus';
import { Plus, Search, Upload } from '../../shared/Icons';
import { buttonClass, inputClass } from './libraryText';
import { SkillCard } from './SkillCard';
import type { SkillImport } from './useSkillImport';

interface SkillCatalogProps {
    skills: SkillFile[];
    metaMap: Record<string, SkillMeta>;
    query: string;
    setQuery: (query: string) => void;
    skillImport: SkillImport;
    onNew: () => void;
    onOpen: (slug: string) => void;
    /** The skill whose delete button was pressed once. */
    armed: string | null;
    setArmed: (slug: string) => void;
    onDelete: (slug: string) => Promise<void>;
}

/** All skills with a search, and the ways to add one: write it, import files or a folder, or fetch it from the web. */
export const SkillCatalog: React.FC<SkillCatalogProps> = ({ skills, metaMap, query, setQuery, skillImport, onNew, onOpen, armed, setArmed, onDelete }) => {
    const { url, setUrl, fetching, fetchFromUrl, importFiles } = skillImport;
    const fileInput = useRef<HTMLInputElement>(null);
    const folderInput = useRef<HTMLInputElement>(null);

    const filtered = useMemo(() => {
        const needle = query.trim().toLowerCase();
        if (!needle) return skills;
        return skills.filter(s =>
            s.slug.includes(needle)
            || s.name.toLowerCase().includes(needle)
            || s.description.toLowerCase().includes(needle));
    }, [skills, query]);

    return (
        <>
            <div className="flex flex-wrap items-center gap-2">
                <div className="relative min-w-0 flex-1">
                    <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-600" aria-hidden="true" />
                    <input
                        value={query}
                        onChange={e => setQuery(e.target.value)}
                        placeholder="Search skills"
                        aria-label="Search skills"
                        className={`${inputClass} pl-8`}
                    />
                </div>
                <button
                    type="button"
                    onClick={onNew}
                    className={buttonClass}
                >
                    <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                    New skill
                </button>
                <button type="button" onClick={() => fileInput.current?.click()} className={buttonClass} title="Import standalone skill .md files">
                    <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                    Import files
                </button>
                <input
                    ref={fileInput}
                    type="file"
                    multiple
                    className="hidden"
                    onChange={e => { void importFiles(e.target.files); e.target.value = ''; }}
                />
                <button type="button" onClick={() => folderInput.current?.click()} className={buttonClass} title="Import a SKILL.md folder with bundled text files; binary assets are not supported">
                    <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                    Import folder
                </button>
                <input
                    ref={folderInput}
                    type="file"
                    multiple
                    {...{ webkitdirectory: '' }}
                    aria-label="Import skill folder"
                    className="hidden"
                    onChange={e => { void importFiles(e.target.files); e.target.value = ''; }}
                />
            </div>
            <div className="flex flex-wrap items-center gap-2">
                <input
                    value={url}
                    onChange={e => setUrl(e.target.value)}
                    placeholder="https://…/SKILL.md"
                    aria-label="Skill URL"
                    data-testid="skills-import-url"
                    className={inputClass}
                />
                <button
                    type="button"
                    data-testid="skills-import-url-go"
                    disabled={fetching || !url.trim()}
                    onClick={() => void fetchFromUrl()}
                    className={`${buttonClass} disabled:opacity-40`}
                >
                    {fetching ? 'Fetching…' : 'Fetch URL'}
                </button>
            </div>

            <div className="flex items-center gap-2 pt-1">
                <h3 className="text-ui-sm text-zinc-500">Your skills</h3>
                <span className="font-figure text-ui-2xs text-zinc-600">{filtered.length} of {skills.length}</span>
            </div>

            <div
                data-testid="skills-catalog-grid"
                className="grid min-h-0 flex-1 grid-cols-1 content-start gap-2 overflow-y-auto custom-scrollbar md:grid-cols-2"
            >
                {filtered.length === 0 && (
                    <p className="col-span-full rounded-control border border-dashed border-hairline px-3 py-8 text-center text-ui-dense text-zinc-500">
                        {skills.length === 0 ? 'No skills yet. Write one, or import a SKILL.md folder.' : 'No skill matches that search.'}
                    </p>
                )}
                {filtered.map(skill => (
                    <SkillCard
                        key={skill.slug}
                        skill={skill}
                        meta={metaMap[skill.slug]}
                        isArmed={armed === skill.slug}
                        onOpen={() => onOpen(skill.slug)}
                        onArmDelete={() => setArmed(skill.slug)}
                        onDelete={() => { void onDelete(skill.slug); }}
                    />
                ))}
            </div>
        </>
    );
};
