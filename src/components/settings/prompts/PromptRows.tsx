import type { FC, ReactNode } from 'react';
import type { PromptRegistryEntry } from '../../../constants/promptRegistry';
import { ChevronRightIcon, FileTextIcon, FolderIcon } from '../../shared/Icons';
import { promptFileName, type PromptGroup } from './promptGroups';

interface RowProps {
    icon: ReactNode;
    title: string;
    isStrong?: boolean;
    detail: string;
    isEdited?: boolean;
    onOpen: () => void;
}

const Row: FC<RowProps> = ({ icon, title, isStrong = false, detail, isEdited = false, onOpen }) => (
    <button
        type="button"
        onClick={onOpen}
        className="w-full flex items-center gap-3.5 px-4 py-3.5 border-b border-hairline last:border-b-0 hover:bg-zinc-800/80 transition-colors text-left"
    >
        <span className="w-9 h-9 rounded-control bg-zinc-800 border border-zinc-700/80 flex items-center justify-center shrink-0">
            {icon}
        </span>
        <span className="flex-1 min-w-0">
            <span className={`block text-ui-base ${isStrong ? 'font-medium ' : ''}text-zinc-100 truncate`} title={title}>
                {title}
            </span>
            <span className="block text-ui-sm text-zinc-500 mt-0.5 truncate" title={detail}>
                {detail}
            </span>
        </span>
        {isEdited && <span className="text-ui-xs first-letter:uppercase text-zinc-500 shrink-0">edited</span>}
        <ChevronRightIcon className="w-4 h-4 text-zinc-600 shrink-0" aria-hidden="true" />
    </button>
);

interface PromptRowProps {
    entry: PromptRegistryEntry;
    isEdited: boolean;
    onOpen: () => void;
}

export const PromptRow: FC<PromptRowProps> = ({ entry, isEdited, onOpen }) => (
    <Row
        icon={<FileTextIcon className="w-4 h-4 text-zinc-400" aria-hidden="true" />}
        title={promptFileName(entry)}
        detail={entry.description}
        isEdited={isEdited}
        onOpen={onOpen}
    />
);

interface GroupRowProps {
    group: PromptGroup;
    editedCount: number;
    onOpen: () => void;
}

export const GroupRow: FC<GroupRowProps> = ({ group: { label, entries }, editedCount, onOpen }) => (
    <Row
        icon={<FolderIcon className="w-4 h-4 text-zinc-400" aria-hidden="true" />}
        title={label}
        isStrong
        detail={`${entries.length} ${entries.length === 1 ? 'prompt' : 'prompts'}${editedCount > 0 ? ` · ${editedCount} edited` : ''}`}
        onOpen={onOpen}
    />
);
