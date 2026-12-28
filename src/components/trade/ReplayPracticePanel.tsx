/**
 * Practice on past candles, one at a time. The coin is hidden and its prices and dates are changed, so the trader cannot
 * remember the outcome. Later candles stay hidden, and results are kept apart from paper and real trades.
 */
import React, { useState } from 'react';
import type { ReplayInterval } from '../../services/paper/replayPractice';
import { fmtChartPrice } from '../../utils/axisPriceFormat';
import { outcomeText } from '../../utils/outcomeTone';
import { Button } from '../ui/Button';
import { SectionLabel } from '../ui/SectionLabel';
import ReplayChart from './replay/ReplayChart';
import { useReplay } from './replay/useReplay';

interface Props {
    symbol: string;
    username: string;
    onClose: () => void;
}

const INTERVALS: readonly ReplayInterval[] = ['15m', '1h', '4h'];

const PercentField: React.FC<{ label: string; value: string; onChange: (value: string) => void }> = ({ label, value, onChange }) => (
    <label className="flex items-center gap-1 text-zinc-400">
        {label}
        <input value={value} onChange={e => onChange(e.target.value)} className="h-7 w-14 rounded-control border border-hairline bg-surface-page px-1.5 font-figure text-zinc-200" />
    </label>
);

const ReplayPracticePanel: React.FC<Props> = ({ symbol, username, onClose }) => {
    const [interval, setBarInterval] = useState<ReplayInterval>('15m');
    const [side, setSide] = useState<'long' | 'short'>('long');
    const [stopPct, setStopPct] = useState('1.0');
    const [targetPct, setTargetPct] = useState('2.0');
    const [thesis, setThesis] = useState('');
    const replay = useReplay(symbol, username, interval, side);
    const { currentBar, indicators, position, result, status, isBlind, priceScale: scale } = replay;
    const enter = (): void => replay.enter({ side, stopPct: Number(stopPct), targetPct: Number(targetPct), thesis });

    return (
        <section data-testid="replay-practice-panel" className="shrink-0 space-y-2.5 border-t border-hairline bg-surface-panel px-3 py-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                    <SectionLabel as="h3">Replay practice</SectionLabel>
                    <span className="rounded-badge border border-hairline px-1.5 py-0.5 font-figure text-ui-2xs text-zinc-300">
                        {replay.name} · {interval}
                    </span>
                    <span className="text-ui-2xs text-zinc-500">Isolated from paper & live equity</span>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                    {INTERVALS.map(tf => (
                        <button
                            key={tf}
                            type="button"
                            onClick={() => setBarInterval(tf)}
                            className={`h-6 rounded-control px-2 text-ui-2xs ${interval === tf ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-500 hover:text-zinc-200'}`}
                        >
                            {tf}
                        </button>
                    ))}
                    <button
                        type="button"
                        aria-pressed={isBlind}
                        onClick={replay.toggleBlind}
                        title="Mask symbol, dates, and raw price scale while preserving RSI, ADX, ATR%, and R:R"
                        className={`h-6 rounded-control border border-hairline px-2 text-ui-2xs ${isBlind ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-500 hover:text-zinc-200'}`}
                    >
                        Blind AI: {isBlind ? 'On' : 'Off'}
                    </button>
                    <Button onClick={() => void replay.copyPrompt()} disabled={!currentBar}>Copy blind prompt</Button>
                    <Button onClick={() => void replay.load()} disabled={replay.isLoading}>New blind bar</Button>
                    <Button onClick={onClose}>Close</Button>
                </div>
            </div>

            <ReplayChart bars={replay.visible} position={position} priceScale={scale} />

            <div className="flex flex-wrap items-center justify-between gap-2 text-ui-xs">
                <div className="flex flex-wrap items-center gap-3 font-figure text-zinc-300">
                    <span>Bar {replay.barNumber}/{replay.barCount || '—'}</span>
                    {currentBar && <span>Close {fmtChartPrice(currentBar.close * scale)}</span>}
                    {indicators?.rsi14 !== undefined && <span className="text-zinc-400">RSI {indicators.rsi14}</span>}
                    {indicators?.adx !== undefined && <span className="text-zinc-400">ADX {indicators.adx}</span>}
                    {indicators?.atrPct !== undefined && <span className="text-zinc-400">ATR {indicators.atrPct}%</span>}
                    {indicators?.emaStack && <span className="text-zinc-400">EMA {indicators.emaStack}</span>}
                </div>
                <div className="flex items-center gap-1.5">
                    <Button onClick={() => replay.advance(1)} disabled={!replay.canStep}>+1 bar</Button>
                    <Button onClick={() => replay.advance(4)} disabled={!replay.canStep}>+4 bars</Button>
                    <Button onClick={replay.togglePlaying} disabled={!replay.canStep}>
                        {replay.isPlaying ? 'Pause' : 'Play'}
                    </Button>
                </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 text-ui-xs">
                {!position ? (
                    <>
                        {(['long', 'short'] as const).map(s => (
                            <button key={s} type="button" onClick={() => setSide(s)} className={`h-7 rounded-control px-2.5 ${side === s ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-500'}`}>
                                {s === 'long' ? 'Long' : 'Short'}
                            </button>
                        ))}
                        <PercentField label="SL%" value={stopPct} onChange={setStopPct} />
                        <PercentField label="TP%" value={targetPct} onChange={setTargetPct} />
                        <input
                            value={thesis}
                            onChange={e => setThesis(e.target.value)}
                            placeholder="One-line thesis (optional)"
                            className="h-7 min-w-[160px] flex-1 rounded-control border border-hairline bg-surface-page px-2 text-zinc-200 placeholder:text-zinc-500"
                        />
                        <Button onClick={enter} disabled={!currentBar}>Enter drill</Button>
                    </>
                ) : (
                    <div className="flex flex-wrap items-center gap-3 font-figure text-zinc-300">
                        <span>Open {position.side.toUpperCase()} @ {fmtChartPrice(position.entryPrice * scale)}</span>
                        <span className="text-zinc-400">SL {fmtChartPrice(position.stopLoss * scale)} · TP {fmtChartPrice(position.takeProfit * scale)} · {position.barsHeld} bars</span>
                        <Button onClick={replay.closeNow}>Close now</Button>
                    </div>
                )}
            </div>

            {(status || result) && (
                <p role="status" className="font-figure text-ui-xs text-zinc-400">
                    {status}
                    {result && (
                        <span className={`ml-2 ${outcomeText(result.outcome)}`}>
                            MFE +{result.mfeR.toFixed(2)}R / MAE {result.maeR.toFixed(2)}R
                        </span>
                    )}
                </p>
            )}
        </section>
    );
};

export default ReplayPracticePanel;
