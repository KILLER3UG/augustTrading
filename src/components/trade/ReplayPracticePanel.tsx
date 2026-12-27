/**
 * ReplayPracticePanel — frozen-bar bar-by-bar replay practice drawer with
 * anti-memorization anonymization (`ASSET_A` + price scaling + clock shift).
 *
 * Strictly hides all bars after `cursorIndex`, runs simulated brackets isolated
 * from paper & live equity, and archives finished drills to `trainingArchive`
 * tagged `provenance.source = 'replay_practice'`.
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { fetchFuturesOHLCV, type Kline } from '../../services/analysis/MarketDataService';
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
} from '../../services/paper/replayPractice';
import { fmtChartPrice } from '../../utils/axisPriceFormat';
import { outcomeText } from '../../utils/outcomeTone';
import { Button } from '../ui/Button';
import { SectionLabel } from '../ui/SectionLabel';

interface Props {
    symbol: string;
    username: string;
    onClose: () => void;
}

const INTERVALS: readonly ReplayInterval[] = ['15m', '1h', '4h'];
const MIN_START_BARS = 60;

const ReplayMiniChart: React.FC<{
    bars: readonly Kline[];
    position: ReplayPosition | null;
    priceScale: number;
}> = ({ bars, position, priceScale }) => {
    const slice = bars.slice(-72);
    if (slice.length < 2) {
        return <div className="flex h-36 items-center justify-center text-ui-xs text-zinc-500">Load bars to begin replay.</div>;
    }
    const w = 640;
    const h = 140;
    const highs = slice.map(b => b.high * priceScale);
    const lows = slice.map(b => b.low * priceScale);
    if (position) {
        highs.push(position.entryPrice * priceScale, position.stopLoss * priceScale, position.takeProfit * priceScale);
        lows.push(position.entryPrice * priceScale, position.stopLoss * priceScale, position.takeProfit * priceScale);
    }
    const maxP = Math.max(...highs);
    const minP = Math.min(...lows);
    const span = Math.max(maxP - minP, maxP * 0.001, 1e-8);
    const yOf = (p: number): number => h - 10 - ((p - minP) / span) * (h - 20);
    const stepX = (w - 20) / Math.max(1, slice.length - 1);
    const points = slice.map((b, i) => `${(10 + i * stepX).toFixed(1)},${yOf(b.close * priceScale).toFixed(1)}`).join(' ');

    return (
        <svg viewBox={`0 0 ${w} ${h}`} className="h-36 w-full rounded-control border border-hairline bg-surface-page" aria-label="Frozen replay chart">
            {position && (
                <>
                    <line x1="0" x2={w} y1={yOf(position.entryPrice * priceScale)} y2={yOf(position.entryPrice * priceScale)} stroke="currentColor" className="text-zinc-400" strokeDasharray="3 3" strokeWidth="1" />
                    <line x1="0" x2={w} y1={yOf(position.stopLoss * priceScale)} y2={yOf(position.stopLoss * priceScale)} stroke="currentColor" className={outcomeText('loss')} strokeDasharray="4 2" strokeWidth="1" />
                    <line x1="0" x2={w} y1={yOf(position.takeProfit * priceScale)} y2={yOf(position.takeProfit * priceScale)} stroke="currentColor" className={outcomeText('win')} strokeDasharray="4 2" strokeWidth="1" />
                </>
            )}
            <polyline fill="none" stroke="currentColor" className="text-zinc-200" strokeWidth="1.5" points={points} />
        </svg>
    );
};

const ReplayPracticePanel: React.FC<Props> = ({ symbol, username, onClose }) => {
    const [interval, setIntervalTf] = useState<ReplayInterval>('15m');
    const [klines, setKlines] = useState<Kline[]>([]);
    const [cursor, setCursor] = useState<number>(MIN_START_BARS);
    const [loading, setLoading] = useState(false);
    const [playing, setPlaying] = useState(false);
    const [anonymize, setAnonymize] = useState(true);
    const [anonParams, setAnonParams] = useState<ReplayAnonymizationParams>(() => generateAnonymizationParams('ASSET_A'));
    const [side, setSide] = useState<'long' | 'short'>('long');
    const [slPct, setSlPct] = useState('1.0');
    const [tpPct, setTpPct] = useState('2.0');
    const [thesis, setThesis] = useState('');
    const [position, setPosition] = useState<ReplayPosition | null>(null);
    const [lastResult, setLastResult] = useState<ReplayPracticeResult | null>(null);
    const [status, setStatus] = useState<string | null>(null);
    const genRef = useRef(0);

    const loadTape = async (tf: ReplayInterval): Promise<void> => {
        const myGen = ++genRef.current;
        setLoading(true);
        setPlaying(false);
        setPosition(null);
        setLastResult(null);
        setStatus(null);
        try {
            const rawRows = await fetchFuturesOHLCV(symbol, tf, 300);
            if (genRef.current !== myGen) return;
            // Exclude any currently forming (unclosed) final bar
            const nowMs = Date.now();
            const barMs = REPLAY_INTERVAL_MS[tf];
            const rows = (rawRows ?? []).filter(k => k.time + barMs <= nowMs);
            if (rows.length < MIN_START_BARS + 20) {
                setKlines([]);
                setStatus('Not enough closed historical candles available for replay.');
                return;
            }
            const maxStart = rows.length - 40;
            const start = MIN_START_BARS + Math.floor(Math.random() * Math.max(1, maxStart - MIN_START_BARS));
            setKlines(rows);
            setCursor(start);
            setAnonParams(generateAnonymizationParams('ASSET_A'));
            setStatus(`Frozen at bar ${start + 1}/${rows.length} — future bars hidden.`);
        } catch (err) {
            if (genRef.current === myGen) setStatus(err instanceof Error ? err.message : 'Failed to load candles.');
        } finally {
            if (genRef.current === myGen) setLoading(false);
        }
    };

    useEffect(() => {
        void loadTape(interval);
        return () => { genRef.current += 1; };
    }, [symbol, interval, username]);

    const visible = useMemo(() => visibleReplayBars(klines, cursor), [klines, cursor]);
    const currentBar = visible[visible.length - 1] ?? null;
    const scale = anonymize ? anonParams.priceScale : 1;
    const indicators = useMemo(
        () => computeReplayIndicatorsAtCursor({
            symbol,
            klines,
            cursorIndex: cursor,
            interval,
            side,
            anonymize: anonymize ? anonParams : null,
        }),
        [symbol, klines, cursor, interval, side, anonymize, anonParams],
    );

    const archiveDrill = async (res: ReplayPracticeResult, targetUser: string): Promise<void> => {
        try {
            const { upsertTrainingRecords } = await import('../../services/learning/trainingArchive');
            await upsertTrainingRecords([replayResultToTrainingRecord(res)], targetUser);
        } catch { /* archive failure must not crash replay UI */ }
    };

    const advance = (steps: number): void => {
        if (klines.length === 0 || cursor >= klines.length - 1) {
            setPlaying(false);
            return;
        }
        const targetUser = username;
        let nextIdx = cursor;
        let curPos = position;
        let finished: ReplayPracticeResult | null = null;
        for (let s = 0; s < steps && nextIdx < klines.length - 1; s++) {
            nextIdx += 1;
            if (curPos) {
                const stepped = stepReplayPosition(curPos, klines, nextIdx);
                if (stepped.status === 'closed') {
                    finished = stepped.result;
                    curPos = null;
                    break;
                }
                curPos = stepped.position;
            }
        }
        // Settle any open position cleanly at end-of-tape instead of stranding it
        if (!finished && curPos && nextIdx >= klines.length - 1) {
            finished = closeReplayPositionManually(curPos, klines, nextIdx, 'end_of_tape');
            curPos = null;
        }
        setCursor(nextIdx);
        setPosition(curPos);
        if (finished) {
            setPlaying(false);
            setLastResult(finished);
            setStatus(`Closed via ${finished.exitReason}: ${finished.realizedR >= 0 ? '+' : ''}${finished.realizedR.toFixed(2)}R (saved to training archive).`);
            void archiveDrill(finished, targetUser);
        } else if (nextIdx >= klines.length - 1) {
            setPlaying(false);
        }
    };

    useEffect(() => {
        if (!playing) return undefined;
        // Single-shot timeout per tick prevents background-tab double-firing on stale closures
        const id = window.setTimeout(() => advance(1), 650);
        return () => window.clearTimeout(id);
    }, [playing, cursor, position, klines, username]);

    const handleEnter = (): void => {
        if (!currentBar || position) return;
        const slNum = Number(slPct);
        const tpNum = Number(tpPct);
        if (!Number.isFinite(slNum) || slNum <= 0 || !Number.isFinite(tpNum) || tpNum <= 0) {
            setStatus('Stop % and Target % must be positive numbers.');
            return;
        }
        const entry = currentBar.close;
        const sl = side === 'long' ? entry * (1 - slNum / 100) : entry * (1 + slNum / 100);
        const tp = side === 'long' ? entry * (1 + tpNum / 100) : entry * (1 - tpNum / 100);
        const opened = openReplayPosition({
            symbol,
            interval,
            klines,
            cursorIndex: cursor,
            side,
            stopLoss: sl,
            takeProfit: tp,
            thesis,
        });
        if (!opened.ok) {
            setStatus(opened.error);
            return;
        }
        setPosition(opened.position);
        setLastResult(null);
        setStatus(`Entered simulated ${side.toUpperCase()} — step forward to reveal outcome.`);
    };

    const handleManualClose = (): void => {
        if (!position) return;
        const res = closeReplayPositionManually(position, klines, cursor, 'manual_close');
        setPosition(null);
        setLastResult(res);
        setStatus(`Closed manually: ${res.realizedR >= 0 ? '+' : ''}${res.realizedR.toFixed(2)}R (saved to training archive).`);
        void archiveDrill(res, username);
    };

    const handleCopyBlindPrompt = async (): Promise<void> => {
        const prompt = buildReplayAnalysisPrompt({
            symbol,
            klines,
            cursorIndex: cursor,
            interval,
            anonymize: anonymize ? anonParams : null,
        });
        try {
            await navigator.clipboard.writeText(prompt);
            setStatus(anonymize ? 'Copied anonymized ASSET_A prompt (zero lookahead).' : 'Copied frozen-bar replay prompt.');
        } catch {
            setStatus('Clipboard unavailable.');
        }
    };

    return (
        <section data-testid="replay-practice-panel" className="shrink-0 space-y-2.5 border-t border-hairline bg-surface-panel px-3 py-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                    <SectionLabel as="h3">Replay practice</SectionLabel>
                    <span className="rounded-badge border border-hairline px-1.5 py-0.5 font-figure text-ui-2xs text-zinc-300">
                        {anonymize ? anonParams.alias : symbol} · {interval}
                    </span>
                    <span className="text-ui-2xs text-zinc-500">Isolated from paper & live equity</span>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                    {INTERVALS.map(tf => (
                        <button
                            key={tf}
                            type="button"
                            onClick={() => setIntervalTf(tf)}
                            className={`h-6 rounded-control px-2 text-ui-2xs ${interval === tf ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-500 hover:text-zinc-200'}`}
                        >
                            {tf}
                        </button>
                    ))}
                    <button
                        type="button"
                        aria-pressed={anonymize}
                        onClick={() => setAnonymize(v => !v)}
                        title="Mask symbol, dates, and raw price scale while preserving RSI, ADX, ATR%, and R:R"
                        className={`h-6 rounded-control border border-hairline px-2 text-ui-2xs ${anonymize ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-500 hover:text-zinc-200'}`}
                    >
                        Blind AI: {anonymize ? 'On' : 'Off'}
                    </button>
                    <Button onClick={() => void handleCopyBlindPrompt()} disabled={!currentBar}>Copy blind prompt</Button>
                    <Button onClick={() => void loadTape(interval)} disabled={loading}>New blind bar</Button>
                    <Button onClick={onClose}>Close</Button>
                </div>
            </div>

            <ReplayMiniChart bars={visible} position={position} priceScale={scale} />

            <div className="flex flex-wrap items-center justify-between gap-2 text-ui-xs">
                <div className="flex flex-wrap items-center gap-3 font-figure text-zinc-300">
                    <span>Bar {klines.length > 0 ? cursor + 1 : 0}/{klines.length || '—'}</span>
                    {currentBar && <span>Close {fmtChartPrice(currentBar.close * scale)}</span>}
                    {indicators?.rsi14 !== undefined && <span className="text-zinc-400">RSI {indicators.rsi14}</span>}
                    {indicators?.adx !== undefined && <span className="text-zinc-400">ADX {indicators.adx}</span>}
                    {indicators?.atrPct !== undefined && <span className="text-zinc-400">ATR {indicators.atrPct}%</span>}
                    {indicators?.emaStack && <span className="text-zinc-400">EMA {indicators.emaStack}</span>}
                </div>
                <div className="flex items-center gap-1.5">
                    <Button onClick={() => advance(1)} disabled={loading || !currentBar || cursor >= klines.length - 1}>+1 bar</Button>
                    <Button onClick={() => advance(4)} disabled={loading || !currentBar || cursor >= klines.length - 1}>+4 bars</Button>
                    <Button onClick={() => setPlaying(v => !v)} disabled={loading || !currentBar || cursor >= klines.length - 1}>
                        {playing ? 'Pause' : 'Play'}
                    </Button>
                </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 text-ui-xs">
                {!position ? (
                    <>
                        <button type="button" onClick={() => setSide('long')} className={`h-7 rounded-control px-2.5 ${side === 'long' ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-500'}`}>Long</button>
                        <button type="button" onClick={() => setSide('short')} className={`h-7 rounded-control px-2.5 ${side === 'short' ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-500'}`}>Short</button>
                        <label className="flex items-center gap-1 text-zinc-400">
                            SL%
                            <input value={slPct} onChange={e => setSlPct(e.target.value)} className="h-7 w-14 rounded-control border border-hairline bg-surface-page px-1.5 font-figure text-zinc-200" />
                        </label>
                        <label className="flex items-center gap-1 text-zinc-400">
                            TP%
                            <input value={tpPct} onChange={e => setTpPct(e.target.value)} className="h-7 w-14 rounded-control border border-hairline bg-surface-page px-1.5 font-figure text-zinc-200" />
                        </label>
                        <input
                            value={thesis}
                            onChange={e => setThesis(e.target.value)}
                            placeholder="One-line thesis (optional)"
                            className="h-7 min-w-[160px] flex-1 rounded-control border border-hairline bg-surface-page px-2 text-zinc-200 placeholder:text-zinc-500"
                        />
                        <Button onClick={handleEnter} disabled={!currentBar}>Enter drill</Button>
                    </>
                ) : (
                    <div className="flex flex-wrap items-center gap-3 font-figure text-zinc-300">
                        <span>Open {position.side.toUpperCase()} @ {fmtChartPrice(position.entryPrice * scale)}</span>
                        <span className="text-zinc-400">SL {fmtChartPrice(position.stopLoss * scale)} · TP {fmtChartPrice(position.takeProfit * scale)} · {position.barsHeld} bars</span>
                        <Button onClick={handleManualClose}>Close now</Button>
                    </div>
                )}
            </div>

            {(status || lastResult) && (
                <p role="status" className="font-figure text-ui-xs text-zinc-400">
                    {status}
                    {lastResult && (
                        <span className={`ml-2 ${outcomeText(lastResult.outcome)}`}>
                            MFE +{lastResult.mfeR.toFixed(2)}R / MAE {lastResult.maeR.toFixed(2)}R
                        </span>
                    )}
                </p>
            )}
        </section>
    );
};

export default ReplayPracticePanel;
