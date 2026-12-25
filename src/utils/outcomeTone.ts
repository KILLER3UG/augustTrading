/** outcomeTone — how a won, lost or even trade is coloured, everywhere it shows. */
import type { PaperOutcome } from '../services/paper/paperReadout';
import { toneClass } from './runStatus';

export const outcomeText = (o: PaperOutcome | undefined): string =>
    (o === 'win' ? toneClass('positive') : o === 'loss' ? toneClass('negative') : 'text-zinc-400');
export const outcomeChip = (o: PaperOutcome): string =>
    (o === 'win' ? `${toneClass('positive', 'surface')} ${toneClass('positive')}`
        : o === 'loss' ? `${toneClass('negative', 'surface')} ${toneClass('negative')}` : 'bg-zinc-800 text-zinc-300');
