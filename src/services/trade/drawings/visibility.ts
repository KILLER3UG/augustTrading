/** On which timeframes a drawing shows. */

import { intervalSeconds, type ChartInterval } from '../../../utils/chartIntervals';
import type { ChartDrawing } from './types';

export const tfSecondsSafe = (tf: string | undefined | null): number | null => {
    if (!tf) return null;
    const sec = intervalSeconds(tf.trim() as ChartInterval);
    return Number.isFinite(sec) && sec > 0 ? sec : null;
};

/**
 * Is the drawing visible on this timeframe? The levels of a plan always are. Then `visibleOnTfs` decides if set. Otherwise it shows on its own timeframe and
 * lower ones. Older drawings without a timeframe show everywhere.
 */
export const isDrawingVisibleOnTf = (
    drawing: Pick<ChartDrawing, 'createdOnTf' | 'visibleOnTfs'> & { persistAcrossTf?: boolean },
    activeTf: string,
): boolean => {
    if (drawing.persistAcrossTf === true) return true;
    if (Array.isArray(drawing.visibleOnTfs) && drawing.visibleOnTfs.length > 0) {
        return drawing.visibleOnTfs.includes(activeTf);
    }
    if (!drawing.createdOnTf) return true;
    if (drawing.createdOnTf === activeTf) return true;
    const createdSec = tfSecondsSafe(drawing.createdOnTf);
    const activeSec = tfSecondsSafe(activeTf);
    if (createdSec === null || activeSec === null) return true;
    return createdSec >= activeSec;
};

/** How many drawings are hidden because they were made on a lower timeframe. */
export const countHiddenLowerTf = (
    drawings: ReadonlyArray<Pick<ChartDrawing, 'createdOnTf' | 'visibleOnTfs' | 'persistAcrossTf'>>,
    activeTf: string,
): number => drawings.filter(d => !isDrawingVisibleOnTf(d, activeTf)).length;
