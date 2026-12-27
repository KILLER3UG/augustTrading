/** The candle colors. */

import { chartColor } from '../../../utils/themeColors';

/** Read from the theme on each call: at import time the styles may not be loaded yet. */
export const CANDLE_UP = (): string => chartColor('--color-emerald-500', '#22c55e');
export const CANDLE_DOWN = (): string => chartColor('--color-rose-500', '#ef4444');
