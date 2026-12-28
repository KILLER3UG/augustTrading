import { useEffect, useMemo, useRef, useState } from 'react';
import { fetchFuturesOHLCV, type Kline } from '../../../services/analysis/MarketDataService';
import {
    buildReplayAnalysisPrompt,
    closeReplayPositionManually,
    computeReplayIndicatorsAtCursor,
    generateAnonymizationParams,
    openReplayPosition,
    REPLAY_INTERVAL_MS,
    replayResultToTrainingRecord,
    stepReplayPosition,
    visibleReplayBars,
    type ReplayAnonymizationParams,
    type ReplayInterval,
    type ReplayPosition,
    type ReplayPracticeResult,
} from '../../../services/paper/replayPractice';

const LOADED_BARS = 300;
/** Shown before the first step, so that the indicators have enough candles. */
const BARS_BEFORE = 60;
/** Left to step through. */
const BARS_AFTER = 40;
const FEWEST_BARS = BARS_BEFORE + 20;
const PLAY_STEP_MS = 650;

const signedR = (r: number): string => `${r >= 0 ? '+' : ''}${r.toFixed(2)}R`;

const archive = async (result: ReplayPracticeResult, username: string): Promise<void> => {
    try {
        const { upsertTrainingRecords } = await import('../../../services/learning/trainingData/trainingArchive');
        await upsertTrainingRecords([replayResultToTrainingRecord(result)], username);
    } catch { /* The practice goes on without the record. */ }
};

export interface ReplayEntry {
    side: 'long' | 'short';
    stopPct: number;
    targetPct: number;
    thesis: string;
}

/** Past candles that stop at a random place, and one practice trade on them. `side` is for the indicators. */
export function useReplay(symbol: string, username: string, interval: ReplayInterval, side: 'long' | 'short') {
    const [klines, setKlines] = useState<Kline[]>([]);
    /** The last visible candle. */
    const [cursor, setCursor] = useState(BARS_BEFORE);
    const [isLoading, setIsLoading] = useState(false);
    const [isPlaying, setIsPlaying] = useState(false);
    const [isBlind, setIsBlind] = useState(true);
    const [disguise, setDisguise] = useState<ReplayAnonymizationParams>(() => generateAnonymizationParams('ASSET_A'));
    const [position, setPosition] = useState<ReplayPosition | null>(null);
    const [result, setResult] = useState<ReplayPracticeResult | null>(null);
    const [status, setStatus] = useState<string | null>(null);
    /** Goes up with every load, so that a late answer is dropped. */
    const generation = useRef(0);

    const load = async (): Promise<void> => {
        const started = ++generation.current;
        setIsLoading(true);
        setIsPlaying(false);
        setPosition(null);
        setResult(null);
        setStatus(null);
        try {
            const loaded = await fetchFuturesOHLCV(symbol, interval, LOADED_BARS);
            if (generation.current !== started) return;
            const now = Date.now();
            const closed = (loaded ?? []).filter(k => k.time + REPLAY_INTERVAL_MS[interval] <= now);
            if (closed.length < FEWEST_BARS) {
                setKlines([]);
                setStatus('Not enough closed historical candles available for replay.');
                return;
            }
            const places = Math.max(1, closed.length - BARS_AFTER - BARS_BEFORE);
            const start = BARS_BEFORE + Math.floor(Math.random() * places);
            setKlines(closed);
            setCursor(start);
            setDisguise(generateAnonymizationParams('ASSET_A'));
            setStatus(`Frozen at bar ${start + 1}/${closed.length} — future bars hidden.`);
        } catch (err) {
            if (generation.current === started) setStatus(err instanceof Error ? err.message : 'Failed to load candles.');
        } finally {
            if (generation.current === started) setIsLoading(false);
        }
    };

    useEffect(() => {
        void load();
        return () => { generation.current += 1; };
    }, [symbol, interval, username]);

    const visible = useMemo(() => visibleReplayBars(klines, cursor), [klines, cursor]);
    const currentBar = visible[visible.length - 1] ?? null;
    const isAtEnd = cursor >= klines.length - 1;
    const anonymize = isBlind ? disguise : null;
    const indicators = useMemo(
        () => computeReplayIndicatorsAtCursor({ symbol, klines, cursorIndex: cursor, interval, side, anonymize }),
        [symbol, klines, cursor, interval, side, anonymize],
    );

    const finish = (finished: ReplayPracticeResult, how: string): void => {
        setPosition(null);
        setResult(finished);
        setStatus(`${how}: ${signedR(finished.realizedR)} (saved to training archive).`);
        void archive(finished, username);
    };

    /** Shows more candles, one by one, until the trade closes or the candles end. */
    const advance = (steps: number): void => {
        const last = klines.length - 1;
        let index = cursor;
        let open = position;
        let finished: ReplayPracticeResult | null = null;
        for (let i = 0; i < steps && index < last && !finished; i++) {
            index += 1;
            if (!open) continue;
            const step = stepReplayPosition(open, klines, index);
            if (step.status === 'closed') finished = step.result;
            else open = step.position;
        }
        if (open && !finished && index > cursor && index >= last) {
            finished = closeReplayPositionManually(open, klines, index, 'end_of_tape');
        }
        if (finished || index >= last) setIsPlaying(false);
        if (index === cursor) return;
        setCursor(index);
        if (finished) finish(finished, `Closed via ${finished.exitReason}`);
        else setPosition(open);
    };

    useEffect(() => {
        if (!isPlaying) return undefined;
        // One timer per step, so a tab in the background cannot step twice.
        const id = window.setTimeout(() => advance(1), PLAY_STEP_MS);
        return () => window.clearTimeout(id);
    }, [isPlaying, cursor, position, klines, username]);

    const enter = ({ stopPct, targetPct, thesis, side: entrySide }: ReplayEntry): void => {
        if (!currentBar || position) return;
        if (!(Number.isFinite(stopPct) && stopPct > 0 && Number.isFinite(targetPct) && targetPct > 0)) {
            setStatus('Stop % and Target % must be positive numbers.');
            return;
        }
        const direction = entrySide === 'long' ? 1 : -1;
        const opened = openReplayPosition({
            symbol,
            interval,
            klines,
            cursorIndex: cursor,
            side: entrySide,
            stopLoss: currentBar.close * (1 - direction * (stopPct / 100)),
            takeProfit: currentBar.close * (1 + direction * (targetPct / 100)),
            thesis,
        });
        if (!opened.ok) {
            setStatus(opened.error);
            return;
        }
        setPosition(opened.position);
        setResult(null);
        setStatus(`Entered simulated ${entrySide.toUpperCase()} — step forward to reveal outcome.`);
    };

    const closeNow = (): void => {
        if (position) finish(closeReplayPositionManually(position, klines, cursor, 'manual_close'), 'Closed manually');
    };

    const copyPrompt = async (): Promise<void> => {
        const prompt = buildReplayAnalysisPrompt({ symbol, klines, cursorIndex: cursor, interval, anonymize });
        try {
            await navigator.clipboard.writeText(prompt);
            setStatus(isBlind ? 'Copied anonymized ASSET_A prompt (zero lookahead).' : 'Copied frozen-bar replay prompt.');
        } catch {
            setStatus('Clipboard unavailable.');
        }
    };

    return {
        /** What the trader may know: the candles so far, and the coin's name only when it is not hidden. */
        name: isBlind ? disguise.alias : symbol,
        priceScale: isBlind ? disguise.priceScale : 1,
        visible, currentBar, indicators, position, result, status, isLoading, isPlaying, isBlind,
        barCount: klines.length,
        barNumber: klines.length > 0 ? cursor + 1 : 0,
        canStep: !isLoading && currentBar !== null && !isAtEnd,
        load, advance, enter, closeNow, copyPrompt,
        toggleBlind: () => setIsBlind(v => !v),
        togglePlaying: () => setIsPlaying(v => !v),
    };
}
