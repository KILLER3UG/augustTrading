/**
 * useSymbolState — state that belongs to one coin. It reads null in the very
 * render that switches coins. Clearing it in an effect is one render too late:
 * the effects of that render (the alert checks) still see the previous coin.
 */
import { useCallback, useEffect, useState } from 'react';

export const useSymbolState = <T>(symbol: string): [T | null, (next: T | ((prev: T | null) => T | null)) => void] => {
    const [held, setHeld] = useState<{ symbol: string; value: T | null }>({ symbol, value: null });
    // Forget a coin that was left, so coming back never shows its old value.
    useEffect(() => { setHeld(h => (h.symbol === symbol ? h : { symbol, value: null })); }, [symbol]);
    const set = useCallback((next: T | ((prev: T | null) => T | null)): void => {
        setHeld(h => {
            const prev = h.symbol === symbol ? h.value : null;
            return { symbol, value: typeof next === 'function' ? (next as (p: T | null) => T | null)(prev) : next };
        });
    }, [symbol]);
    return [held.symbol === symbol ? held.value : null, set];
};
