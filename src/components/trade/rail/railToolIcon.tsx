import type React from 'react';
import type { DrawTool } from '../../../services/trade/chartDrawings';
import { toneClass } from '../../../utils/runStatus';
import {
    ArrowDown,
    ArrowRight,
    ArrowUp,
    ArrowUpRight,
    Eraser,
    Grid3x3,
    Layers,
    Minus,
    MousePointer2,
    Pencil,
    Ruler,
    Square,
    TrendingUp,
    Type,
} from '../../shared/Icons';

export const renderRailToolIcon = (tool: DrawTool): React.ReactNode => {
    switch (tool) {
        case 'cursor':
            return <MousePointer2 className="h-3.5 w-3.5" aria-hidden="true" />;
        case 'trend':
            return <TrendingUp className="h-3.5 w-3.5" aria-hidden="true" />;
        case 'hline':
            return <Minus className="h-3.5 w-3.5" aria-hidden="true" />;
        case 'hray':
            return <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />;
        case 'vline':
            return <span className="inline-block h-3.5 w-px bg-current" aria-hidden="true" />;
        case 'channel':
            return <Layers className="h-3.5 w-3.5" aria-hidden="true" />;
        case 'fib':
            return <Grid3x3 className="h-3.5 w-3.5" aria-hidden="true" />;
        case 'ray':
            return <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />;
        case 'rect':
            return <Square className="h-3.5 w-3.5" aria-hidden="true" />;
        case 'price_range':
            return <Ruler className="h-3.5 w-3.5" aria-hidden="true" />;
        case 'long_position':
            return <ArrowUp className={`h-3.5 w-3.5 ${toneClass('positive')}`} aria-hidden="true" />;
        case 'short_position':
            return <ArrowDown className={`h-3.5 w-3.5 ${toneClass('negative')}`} aria-hidden="true" />;
        case 'brush':
            return <Pencil className="h-3.5 w-3.5" aria-hidden="true" />;
        case 'text':
            return <Type className="h-3.5 w-3.5" aria-hidden="true" />;
        case 'arrow':
            return <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />;
        case 'erase':
            return <Eraser className="h-3.5 w-3.5" aria-hidden="true" />;
        case 'measure':
            return <Ruler className="h-3.5 w-3.5" aria-hidden="true" />;
        default:
            return <MousePointer2 className="h-3.5 w-3.5" aria-hidden="true" />;
    }
};
