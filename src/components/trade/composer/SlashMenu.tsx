import React, { useEffect, useMemo, useState } from 'react';
import { useEscapeClose } from '../../../hooks/useEscapeClose';
import { subscribeMemoryFilesChanged } from '../../../services/learning/notebook/saveNotebook';
import { listSkillFiles } from '../../../services/learning/skills/skillFiles';
import { cachedSkillStatusRows, filterArchivedSkillRows } from '../../../services/learning/skills/skillStatus';
import { SLASH_COMMAND_SUGGESTIONS } from '../../../utils/composerRefs';
import { humanizeSkillTitle } from '../../../utils/uiFormatting';

export interface SlashSkill {
    slug: string;
    name: string;
    description: string;
}

const useAvailableSkills = (installedSkills?: SlashSkill[]): SlashSkill[] => {
    const [skillsVersion, setSkillsVersion] = useState(0);
    useEffect(() => {
        if (installedSkills) return;
        return subscribeMemoryFilesChanged(() => setSkillsVersion(v => v + 1));
    }, [installedSkills]);
    return useMemo(() => {
        if (installedSkills) return installedSkills;
        void skillsVersion;
        const statuses = cachedSkillStatusRows();
        const rows = listSkillFiles().map(s => ({ slug: s.slug, name: s.name, description: s.description }));
        return filterArchivedSkillRows(rows, statuses);
    }, [installedSkills, skillsVersion]);
};

/** What the slash menu offers for this draft. It shows while the draft is only `/` and part of a name, and hides once
 *  the name is complete or the trader pressed Escape on this exact text. */
export const useSlashMenu = (draft: string, ready: boolean, installedSkills?: SlashSkill[]) => {
    const availableSkills = useAvailableSkills(installedSkills);
    const [dismissedFor, setDismissedFor] = useState<string | null>(null);
    const text = draft.trimStart();
    const token = /^\/([a-z0-9-]*)$/i.exec(text);
    const query = token ? token[1].toLowerCase() : '';
    const commands = token
        ? SLASH_COMMAND_SUGGESTIONS.filter(c => c.command.startsWith(query) || c.description.toLowerCase().includes(query))
        : [];
    const skills = token
        ? availableSkills.filter(s =>
            s.slug.toLowerCase().includes(query)
            || humanizeSkillTitle(s.name, s.slug).toLowerCase().includes(query)
            || s.description.toLowerCase().includes(query))
        : [];
    const isComplete = !!token && (SLASH_COMMAND_SUGGESTIONS.some(c => c.command === query)
        || availableSkills.some(s => s.slug.toLowerCase() === query));
    const open = ready && (commands.length > 0 || skills.length > 0) && !isComplete && dismissedFor !== text;
    useEscapeClose(open, () => setDismissedFor(text));
    return { open, commands, skills };
};

interface SlashMenuProps {
    commands: typeof SLASH_COMMAND_SUGGESTIONS;
    skills: SlashSkill[];
    onPick: (name: string) => void;
}

export const SlashMenu: React.FC<SlashMenuProps> = ({ commands, skills, onPick }) => (
    <div
        data-testid="slash-autocomplete-menu"
        role="listbox"
        aria-label="Slash commands and skills"
        className="absolute bottom-full left-0 right-0 z-shield mb-1.5 max-h-64 overflow-y-auto custom-scrollbar rounded-card border border-hairline bg-surface-panel p-1 shadow-elevated"
    >
        {commands.length > 0 && (
            <div>
                <div className="px-2.5 py-1 text-ui-2xs font-semibold text-zinc-500">
                    Commands
                </div>
                {commands.map(item => (
                    <button
                        key={item.command}
                        type="button"
                        role="option"
                        data-testid={`slash-option-${item.command}`}
                        onClick={() => onPick(item.command)}
                        className="flex w-full items-center justify-between gap-3 rounded-control px-2.5 py-1.5 text-left text-ui-dense transition-colors hover:bg-zinc-800"
                    >
                        <span className="shrink-0 whitespace-nowrap font-figure font-medium text-zinc-100">{item.usage}</span>
                        <span className="truncate text-ui-2xs text-zinc-500">{item.description}</span>
                    </button>
                ))}
            </div>
        )}
        {skills.length > 0 && (
            <div className={commands.length > 0 ? 'mt-1 border-t border-hairline pt-1' : undefined}>
                <div className="px-2.5 py-1 text-ui-2xs font-semibold text-zinc-500">
                    Skills
                </div>
                {skills.map(skill => (
                    <button
                        key={skill.slug}
                        type="button"
                        role="option"
                        data-testid={`slash-skill-option-${skill.slug}`}
                        onClick={() => onPick(skill.slug)}
                        className="flex w-full items-center justify-between gap-3 rounded-control px-2.5 py-1.5 text-left text-ui-dense transition-colors hover:bg-zinc-800"
                    >
                        <span className="shrink-0 font-mono font-medium text-zinc-100">
                            /{skill.slug}
                        </span>
                        <span className="min-w-0 flex-1 truncate text-ui-2xs text-zinc-400">
                            {humanizeSkillTitle(skill.name, skill.slug)}
                            {skill.description ? ` — ${skill.description}` : ''}
                        </span>
                    </button>
                ))}
            </div>
        )}
    </div>
);
