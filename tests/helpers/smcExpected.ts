/** The TypeScript structure read in the shape of Rust's `read_smc`, for the fixture exporter and the parity test. */
import type { Kline } from '../../src/types';

type Smc = typeof import('../../src/services/market/structure/structureRead') & typeof import('../../src/services/market/structure/candles');
type Swing = typeof import('../../src/services/market/swingStructureCore');

export const smcExpected = (smc: Smc, swing: Swing, candles: Kline[], currentPrice: number): unknown => {
    const read = smc.buildSmcStructureRead({ klines1h: candles, klines4h: candles, currentPrice, dolLevels: [] });
    const s = swing.readStructure(candles.slice(0, -1));
    const said = (word: string): boolean => !!read.cvd?.divergences.some(d => d.startsWith(word));
    return {
        structure: s && { trend: s.trend, lastBreak: s.lastBreak },
        atr14: smc.atr14(candles),
        equalHighs: read.equalLevels.equalHighs,
        equalLows: read.equalLevels.equalLows,
        fvg: read.fvg,
        orderBlocks: read.orderBlocks,
        premiumDiscount: read.premiumDiscount,
        cvd: read.cvd && { sessionCvd: read.cvd.sessionCvd, trend: read.cvd.trend, bearishDivergence: said('bearish'), bullishDivergence: said('bullish') },
        measuredMove: read.measuredMove,
        sweepReversals: read.sweepReversals.map(({ text: _text, ...rest }) => rest),
    };
};
