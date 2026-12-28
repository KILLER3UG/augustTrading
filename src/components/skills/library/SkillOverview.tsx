import React from 'react';
import type { SkillFile } from '../../../services/learning/skills/skillFiles';
import { FileText } from '../../shared/Icons';

/** What the skill is for, and the facts about its files. */
export const SkillOverview: React.FC<{ skill: SkillFile }> = ({ skill }) => (
    <div className="flex flex-col gap-4 md:flex-row">
        <div className="min-w-0 flex-1">
            <p className="text-ui-dense text-zinc-500">Description</p>
            <p className="mt-1 whitespace-pre-wrap text-ui-base leading-relaxed text-zinc-200">{skill.description || 'No description'}</p>
        </div>
        <aside className="w-full shrink-0 rounded-control border border-hairline bg-surface-panel/60 p-3 md:w-64">
            <p className="text-ui-dense text-zinc-500">Source</p>
            <p className="mt-0.5 flex items-center gap-1.5 text-ui-dense text-zinc-200">
                <FileText className="h-3.5 w-3.5 text-zinc-500" aria-hidden="true" />
                The notebook
            </p>
            <p className="mt-3 text-ui-dense text-zinc-500">Slug</p>
            <p className="mt-0.5 break-all font-mono text-ui-dense text-zinc-300">{skill.slug}</p>
            <p className="mt-3 text-ui-dense text-zinc-500">Revision</p>
            <p className="mt-0.5 break-all font-mono text-ui-dense text-zinc-300">{skill.version}</p>
            <p className="mt-3 text-ui-dense text-zinc-500">Support files</p>
            <p className="mt-0.5 text-ui-dense text-zinc-200">{skill.bundled.length}</p>
            <p className="mt-3 border-t border-hairline pt-2 text-ui-2xs leading-relaxed text-zinc-500">
                Context, never a veto — the model reads this document; it does not gate a trade on it.
            </p>
        </aside>
    </div>
);
