import { useCallback, useState } from 'react';
import { normalizeFavoriteTools, toggleFavoriteTool } from '../../../../services/trade/chartDeckCore';
import type { DrawTool } from '../../../../services/trade/chartDrawings';
import { getActiveUsername } from '../../../../utils/activeUser';

const storageKey = (): string => `august_chart_favorites_v1_${getActiveUsername() || 'default'}`;

/** The tools in the favorites bar, saved per user. */
export const useFavoriteTools = (): [DrawTool[], (tool: DrawTool) => void] => {
    const [favorites, setFavorites] = useState<DrawTool[]>(() => {
        try {
            const raw = localStorage.getItem(storageKey());
            return raw ? normalizeFavoriteTools(JSON.parse(raw)) : [];
        } catch {
            return [];
        }
    });
    const toggle = useCallback((tool: DrawTool): void => {
        setFavorites(prev => {
            const next = toggleFavoriteTool(prev, tool);
            try { localStorage.setItem(storageKey(), JSON.stringify(next)); } catch { /* storage is full or blocked */ }
            return next;
        });
    }, []);
    return [favorites, toggle];
};
