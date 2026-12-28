import { awayFrom, usd } from './candles';

/** A weekly or monthly high, low or open. */
export interface PeriodLevel {
    label: string;
    price: number;
    /** Whether the price has traded through it in this period. */
    tested: boolean;
}

/** T1 is inside the range of the targets, T2 at its edge. */
export interface DolTarget {
    label: string;
    price: number;
    tier: 'T1' | 'T2';
}

/** The nearest four levels that the price has not traded through. The price is drawn to them. */
export const buildDolTargets = (currentPrice: number, levels: PeriodLevel[]): DolTarget[] => {
    const distance = ({ price }: PeriodLevel): number => Math.abs(price - currentPrice);
    const nearest = levels
        .filter(l => Number.isFinite(l.price) && l.price > 0 && !l.tested)
        .sort((a, b) => distance(a) - distance(b))
        .slice(0, 4);
    const prices = nearest.map(l => l.price);
    const edges = [Math.max(...prices), Math.min(...prices)];
    return nearest.map(({ label, price }) => ({ label, price, tier: edges.includes(price) ? 'T2' : 'T1' }));
};

export const describeTarget = (t: DolTarget, currentPrice: number): string =>
    `${t.tier} ${t.label} ${usd(t.price)} (${awayFrom(currentPrice, t.price)} away)`;
