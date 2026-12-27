/** Which page is open. Stored, so that the app starts there again. Unknown values open Trade. */

import { useEffect, useState } from 'react';

export type AppSurface = 'trade' | 'agents' | 'settings';

const KEY = 'august_surface_v1';
const VALID: readonly string[] = ['trade', 'agents', 'settings'];

export const useSurface = (): { surface: AppSurface; setSurface: (s: AppSurface) => void } => {
    const [surface, setSurface] = useState<AppSurface>(() => {
        try {
            const stored = localStorage.getItem(KEY);
            // Older stored values: some pages were renamed, and four are now sections of Settings. All of them open
            // Trade.
            if (stored === 'boards' || stored === 'chat') return 'trade';
            return stored && VALID.includes(stored) ? stored as AppSurface : 'trade';
        } catch { return 'trade'; }
    });
    useEffect(() => {
        try { localStorage.setItem(KEY, surface); } catch { /* private mode */ }
    }, [surface]);
    return { surface, setSurface };
};
