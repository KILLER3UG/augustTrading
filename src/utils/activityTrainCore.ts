/**
 * activityTrainCore — self-verbed priority-ordered activity summary builder
 * ported from OpenCode's `session-view/src/turns/labels.rs`.
 *
 * Turns paired tool calls into calm, high-signal trading summaries like:
 *   `Emitted signal · Checked derivatives, order book · Read 3 timeframes`
 * with width-aware overflow trimming into a `+N` monochrome micro-badge.
 */

import { pairToolRows, isHarnessNoticeLine } from './turnStatus';

export interface ActivityCar {
    readonly id: string;
    readonly priority: number;
    readonly text: string;
    readonly count: number;
}

export interface ActivityTrainSummary {
    readonly cars: readonly ActivityCar[];
    readonly fullText: string;
    readonly visible: readonly string[];
    readonly overflowCount: number;
}

type CategoryDef = {
    readonly id: string;
    readonly priority: number;
    readonly match: RegExp;
    readonly format: (count: number, labels: string[]) => string;
};

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

const CATEGORIES: readonly CategoryDef[] = [
    {
        id: 'decision',
        priority: 1,
        match: /signal|trade plan|present_trade|emit_signal|decline/i,
        format: (count, labels) => {
            if (labels.some(l => /signal/i.test(l))) return count === 1 ? 'Emitted signal' : `Emitted ${plural(count, 'signal')}`;
            if (labels.some(l => /decline/i.test(l))) return 'Declined setup';
            return count === 1 ? 'Presented plan' : `Presented ${plural(count, 'plan')}`;
        },
    },
    {
        id: 'chart_write',
        priority: 2,
        match: /draw|watch|alert|wake|mark trade/i,
        format: (count, labels) => {
            const hasWatch = labels.some(l => /watch|alert|wake/i.test(l));
            const hasDraw = labels.some(l => /draw|mark/i.test(l));
            if (hasDraw && hasWatch) return `Updated chart (${count})`;
            if (hasWatch) return `Armed ${plural(count, 'watch', 'watches')}`;
            return `Drew ${plural(count, 'level')}`;
        },
    },
    {
        id: 'backtest',
        priority: 3,
        match: /replay|base rate|backtest|cluster|screener|scout/i,
        format: (count, labels) => {
            if (labels.some(l => /screener|scout/i.test(l))) return count === 1 ? 'Scanned market' : `Scanned ${plural(count, 'set')}`;
            return count === 1 ? 'Checked base rate' : `Ran ${plural(count, 'replay')}`;
        },
    },
    {
        id: 'derivatives',
        priority: 4,
        match: /derivative|funding|open interest|order book|liquidation|spot vs perp|basis/i,
        format: (count, labels) => {
            const uniq = [...new Set(labels.map(l => l.toLowerCase()))];
            if (uniq.length <= 2) return `Checked ${uniq.join(', ')}`;
            return `Checked ${plural(count, 'flow feed')}`;
        },
    },
    {
        id: 'structure',
        priority: 5,
        match: /indicator|key level|swing|volume profile|market packet|price|timeframe|chart|session|btc/i,
        format: (count) => `Read ${plural(count, 'market read')}`,
    },
    {
        id: 'skill_memory',
        priority: 6,
        match: /skill|memory|notebook|journal|recall|trade math/i,
        format: (count, labels) => {
            if (labels.every(l => /skill/i.test(l))) return `Opened ${plural(count, 'skill')}`;
            if (labels.every(l => /math/i.test(l))) return 'Computed trade math';
            return `Checked ${plural(count, 'record')}`;
        },
    },
];

/** Build a priority-ordered activity train from raw desk tool event lines. */
export function buildActivityTrain(rawLines: readonly string[], maxChars = 64): ActivityTrainSummary {
    const cleanLines = (rawLines ?? []).filter(l => !isHarnessNoticeLine(l));
    const paired = pairToolRows(cleanLines);
    if (paired.length === 0) {
        return { cars: [], fullText: '', visible: [], overflowCount: 0 };
    }

    const buckets = new Map<string, { def: CategoryDef; count: number; labels: string[] }>();
    const otherLabels: string[] = [];

    for (const row of paired) {
        const hit = CATEGORIES.find(c => c.match.test(row.label));
        if (hit) {
            const entry = buckets.get(hit.id) ?? { def: hit, count: 0, labels: [] };
            entry.count += 1;
            entry.labels.push(row.label);
            buckets.set(hit.id, entry);
        } else {
            otherLabels.push(row.label);
        }
    }

    const cars: ActivityCar[] = [...buckets.values()]
        .sort((a, b) => a.def.priority - b.def.priority)
        .map(({ def, count, labels }) => ({
            id: def.id,
            priority: def.priority,
            text: def.format(count, labels),
            count,
        }));

    if (otherLabels.length > 0) {
        cars.push({
            id: 'other',
            priority: 99,
            text: `Ran ${plural(otherLabels.length, 'tool')}`,
            count: otherLabels.length,
        });
    }

    const fullText = cars.map(c => c.text).join(' · ');
    const fitted = fitActivityCars(cars.map(c => c.text), maxChars);
    return {
        cars,
        fullText,
        visible: fitted.visible,
        overflowCount: fitted.overflowCount,
    };
}

/** Fit train-car strings into `maxChars`, reserving room for a `+N` badge when overflowing. */
export function fitActivityCars(
    cars: readonly string[],
    maxChars = 64,
): { readonly visible: readonly string[]; readonly overflowCount: number } {
    if (cars.length === 0) return { visible: [], overflowCount: 0 };
    const limit = Math.max(20, maxChars);
    const visible: string[] = [];
    let used = 0;

    for (let i = 0; i < cars.length; i++) {
        const car = cars[i];
        const sep = visible.length > 0 ? 3 : 0; // ' · '
        const remainingAfter = cars.length - (i + 1);
        const badgeReserve = remainingAfter > 0 ? 5 : 0; // ' +N'
        if (visible.length === 0 || used + sep + car.length + badgeReserve <= limit) {
            visible.push(car);
            used += sep + car.length;
        } else {
            return { visible, overflowCount: cars.length - visible.length };
        }
    }

    return { visible, overflowCount: 0 };
}
