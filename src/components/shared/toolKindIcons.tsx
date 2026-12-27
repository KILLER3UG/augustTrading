/** The icon for each kind of tool (utils/toolKinds.ts), the same in chat and Settings. */
import React from 'react';
import { Cpu, FileText, NotebookPen, Palette, Search, Target, Wrench } from './Icons';
import type { ToolKind } from '../../utils/toolKinds';

export const KIND_GLYPH: Record<ToolKind, React.FC<{ className?: string }>> = {
    read: FileText,
    search: Search,
    compute: Cpu,
    draw: Palette,
    write: NotebookPen,
    present: Target,
    other: Wrench,
};
