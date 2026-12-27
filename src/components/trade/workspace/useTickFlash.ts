import { useEffect, useRef, useState } from 'react';

/** The smallest move that flashes, in basis points, and the shortest time between two flashes. */
const TICK_FLASH_MIN_BPS = 2;
const TICK_FLASH_COOLDOWN_MS = 900;

/** Flashes the price green or red. Measured from the last price that flashed, so a slow steady move still
 *  shows. `seq` goes up each time: use it as the key, or the animation does not start again. */
export const useTickFlash = (price: number | undefined): { cls: string; seq: number } => {
    const prevRef = useRef<number | undefined>(undefined);
    const lastAtRef = useRef(0);
    const [flash, setFlash] = useState<{ cls: string; seq: number }>({ cls: '', seq: 0 });
    useEffect(() => {
        if (typeof price !== 'number' || !Number.isFinite(price) || price <= 0) return;
        const prev = prevRef.current;
        if (prev === undefined) {
            prevRef.current = price;
            return;
        }
        const deltaBps = (Math.abs(price - prev) / prev) * 10_000;
        const now = Date.now();
        if (deltaBps < TICK_FLASH_MIN_BPS || now - lastAtRef.current < TICK_FLASH_COOLDOWN_MS) return;
        prevRef.current = price;
        lastAtRef.current = now;
        setFlash(f => ({ cls: price > prev ? 'tick-up' : 'tick-down', seq: f.seq + 1 }));
    }, [price]);
    return flash;
};
