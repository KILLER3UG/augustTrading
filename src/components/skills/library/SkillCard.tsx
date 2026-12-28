import React from 'react';
import type { SkillFile } from '../../../services/learning/skills/skillFiles';
import type { SkillMeta } from '../../../services/learning/skills/skillStatus';
import { TONE } from '../../../utils/runStatus';
import { humanizeSkillTitle } from '../../../utils/uiFormatting';
import { Layers, Trash2 } from '../../shared/Icons';

interface SkillCardProps {
    skill: SkillFile;
    meta: SkillMeta | undefined;
    /** The delete button was pressed once; the next press deletes. */
    isArmed: boolean;
    onOpen: () => void;
    onArmDelete: () => void;
    onDelete: () => void;
}

/** A skill that a model wrote and nobody checked is on probation. A skill without a status shows no label. */
const statusLabelOf = (meta: SkillMeta | undefined): string | null => {
    if (meta?.status === 'verified') return 'Verified';
    if (meta?.status === 'stale') return 'Stale';
    if (meta?.status === 'archived') return 'Archived';
    if (meta?.status === 'probation' || meta?.createdBy === 'agent' || meta?.createdBy === 'review') return 'Probation';
    return null;
};

export const SkillCard: React.FC<SkillCardProps> = ({ skill, meta, isArmed, onOpen, onArmDelete, onDelete }) => {
    const displayTitle = humanizeSkillTitle(skill.name, skill.slug);
    const statusLabel = statusLabelOf(meta);
    return (
        <div className="relative">
            <button
                type="button"
                onClick={onOpen}
                data-testid="skills-catalog-card"
                aria-label={`Read ${displayTitle}`}
                className="flex h-full w-full flex-col gap-1.5 rounded-control border border-hairline bg-surface-panel p-3 pr-10 text-left transition-colors hover:border-line hover:bg-zinc-800/70 focus:outline-none focus-visible:ring-1 focus-visible:ring-zinc-500"
            >
                <span className="flex items-center gap-2">
                    <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-control bg-zinc-800 text-zinc-400">
                        <Layers className="h-3.5 w-3.5" aria-hidden="true" />
                    </span>
                    <span className="min-w-0 flex-1 truncate text-ui-base font-medium text-zinc-100" title={displayTitle}>{displayTitle}</span>
                    {statusLabel && (
                        <span
                            data-testid={`skill-status-${skill.slug}`}
                            className={`shrink-0 rounded-control border px-1.5 py-0.5 text-ui-2xs font-medium ${
                                statusLabel === 'Verified'
                                    ? 'border-zinc-500/40 bg-zinc-800 text-zinc-200'
                                    : 'border-hairline bg-surface-page/60 text-zinc-400'
                            }`}
                        >
                            {statusLabel}
                        </span>
                    )}
                </span>
                <span className="line-clamp-2 text-ui-dense text-zinc-500">{skill.description || 'No description'}</span>
            </button>
            <button
                type="button"
                data-testid={`skill-delete-${skill.slug}`}
                aria-label={isArmed ? `Confirm delete ${displayTitle}` : `Delete ${displayTitle}`}
                title={isArmed ? 'Press again to delete this skill and its bundled files' : 'Delete'}
                onClick={isArmed ? onDelete : onArmDelete}
                className={`absolute right-1.5 top-1.5 grid h-7 w-7 place-items-center rounded-control border transition-colors focus:outline-none focus-visible:ring-1 focus-visible:ring-zinc-500 ${isArmed ? `${TONE.negative.strongBorder} ${TONE.negative.strongSurface} ${TONE.negative.ink}` : `border-transparent text-zinc-600 ${TONE.negative.hoverBorder} ${TONE.negative.hoverSoftText}`}`}
            >
                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
        </div>
    );
};
