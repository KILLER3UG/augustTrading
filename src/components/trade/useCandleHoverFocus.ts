/**
 * useCandleHoverFocus — the candle hover focus animation state.
 *
 * Lifted out of `TradingChart` as a pure move: the animation runs entirely on
 * the overlay canvas via rAF, so hovering never causes per-frame React
 * renders or 1000-bar series rewrites, and the loop stops completely once the
 * active enter/leave transitions settle. The chart still owns the repaint
 * path and passes it in.
 */
import { useCallback, useEffect, useRef } from 'react';
import { stepCandleHoverMap } from './candleHoverAnimation';
import type { ChartInterval } from '../../utils/chartIntervals';
import type { DrawTool } from '../../services/trade/chartDrawings';

interface CandleHoverFocusInput {
    symbol: string;
    interval: ChartInterval;
    tool: DrawTool;
    scheduleRepaint: () => void;
    /** The latest repaint, so an animation frame paints through the same path as everything else. */
    repaintRef: { current: () => void };
}

export interface CandleHoverFocus {
    hoveredCandleTimeRef: { current: number | null };
    hoverAnimsRef: { current: Map<number, number> };
    stopHoverAnimation: () => void;
    setHoveredCandle: (time: number | null) => void;
}

export const useCandleHoverFocus = ({
    symbol,
    interval,
    tool,
    scheduleRepaint,
    repaintRef,
}: CandleHoverFocusInput): CandleHoverFocus => {
    const hoveredCandleTimeRef = useRef<number | null>(null);
    const hoverAnimsRef = useRef<Map<number, number>>(new Map());
    const hoverRafRef = useRef<number | null>(null);
    const hoverLastTsRef = useRef<number | null>(null);

    const stopHoverAnimation = useCallback((): void => {
        if (hoverRafRef.current !== null) {
            window.cancelAnimationFrame(hoverRafRef.current);
            hoverRafRef.current = null;
        }
        hoverLastTsRef.current = null;
    }, []);

    const setHoveredCandle = useCallback((time: number | null): void => {
        if (hoveredCandleTimeRef.current === time) return;
        hoveredCandleTimeRef.current = time;
        const reducedMotion = typeof window !== 'undefined'
            && typeof window.matchMedia === 'function'
            && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        if (reducedMotion) {
            stopHoverAnimation();
            stepCandleHoverMap(hoverAnimsRef.current, time, 0, true);
            scheduleRepaint();
            return;
        }
        if (hoverRafRef.current !== null) return;
        hoverLastTsRef.current = null;
        const tick = (now: number): void => {
            const dt = hoverLastTsRef.current === null ? 16 : now - hoverLastTsRef.current;
            hoverLastTsRef.current = now;
            const stillAnimating = stepCandleHoverMap(
                hoverAnimsRef.current,
                hoveredCandleTimeRef.current,
                dt,
                false,
            );
            repaintRef.current();
            if (stillAnimating) {
                hoverRafRef.current = window.requestAnimationFrame(tick);
            } else {
                hoverRafRef.current = null;
                hoverLastTsRef.current = null;
            }
        };
        hoverRafRef.current = window.requestAnimationFrame(tick);
    }, [scheduleRepaint, stopHoverAnimation, repaintRef]);

    // Clear candle hover highlight whenever the instrument, interval, or active
    // drawing tool changes so a stale bar from another series never lingers.
    useEffect(() => {
        hoveredCandleTimeRef.current = null;
        hoverAnimsRef.current.clear();
        stopHoverAnimation();
        scheduleRepaint();
    }, [symbol, interval, stopHoverAnimation, scheduleRepaint]);

    useEffect(() => {
        if (tool !== 'cursor') setHoveredCandle(null);
    }, [tool, setHoveredCandle]);

    return { hoveredCandleTimeRef, hoverAnimsRef, stopHoverAnimation, setHoveredCandle };
};
