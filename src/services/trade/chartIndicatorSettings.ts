/**
 * Which indicators each trader has on the chart. By default only price and volume; the trader or the tool
 * `toggle_chart_study` turns on others. Only that is stored; the values come from `chartIndicators.ts`.
 */

export type ChartIndicatorId =
    | 'volume'
    | 'ema20'
    | 'ema200'
    | 'boll'
    | 'rsi'
    | 'macd'
    | 'tsi'
    | 'vwap'
    | 'avwap'
    | 'volumeProfile'
    | 'volumeProfileSession'
    | 'sessionLevels'
    | 'swings'
    | 'cvd'
    | 'funding';

export interface ChartIndicatorSettings {
    /** Only on or off. The numbers, such as the 20 in EMA20, are fixed in `chartIndicators.ts`. */
    visible: Record<ChartIndicatorId, boolean>;
}

export const CHART_INDICATOR_IDS = [
    'volume', 'ema20', 'ema200', 'boll', 'rsi', 'macd',
    'tsi', 'vwap', 'avwap', 'volumeProfile', 'volumeProfileSession', 'sessionLevels', 'swings', 'cvd', 'funding',
] as const satisfies readonly ChartIndicatorId[];

/** The clean chart: price + volume, nothing else (owner 1.4.1). */
export const DEFAULT_CHART_INDICATOR_SETTINGS: ChartIndicatorSettings = {
    visible: {
        volume: true,
        ema20: false,
        ema200: false,
        boll: false,
        rsi: false,
        macd: false,
        tsi: false,
        vwap: false,
        avwap: false,
        volumeProfile: false,
        volumeProfileSession: false,
        sessionLevels: false,
        swings: false,
        cvd: false,
        funding: false,
    },
};

const keyFor = (username: string): string => `chart_indicators_v1_${username}`;

/** The names in the legend and the menu, as OKX has them. */
export const CHART_INDICATOR_LABELS: Record<ChartIndicatorId, string> = {
    volume: 'Volume',
    ema20: 'EMA(20)',
    ema200: 'EMA(200)',
    boll: 'BOLL(20, 2)',
    rsi: 'RSI(14)',
    macd: 'MACD(12, 26, 9)',
    tsi: 'TSI(25, 13, 13)',
    vwap: 'VWAP (session)',
    avwap: 'Anchored VWAP (Alt+click to anchor)',
    volumeProfile: 'Volume profile',
    volumeProfileSession: 'Volume profile (session)',
    sessionLevels: 'Session levels',
    swings: 'Swings / BOS',
    cvd: 'CVD',
    funding: 'Funding & OI',
};

/**
 * Where each is drawn: `main` over the candles, `sub` in an area of its own below. The volume profile is at the right
 * edge of `main`.
 */
export const CHART_INDICATOR_PANE: Partial<Record<ChartIndicatorId, 'main' | 'sub'>> = {
    volume: 'main',
    ema20: 'main',
    ema200: 'main',
    boll: 'main',
    rsi: 'sub',
    macd: 'sub',
    tsi: 'sub',
    vwap: 'main',
    avwap: 'main',
    volumeProfile: 'main',
    volumeProfileSession: 'main',
    // Canvas overlays drawn by `repaint`, not series — still 'main'.
    sessionLevels: 'main',
    swings: 'main',
    cvd: 'sub',
    funding: 'sub',
};

/** The stored choice. Unknown names are dropped, missing ones get the default. */
export const readChartIndicatorSettings = (username: string): ChartIndicatorSettings => {
    try {
        const raw = localStorage.getItem(keyFor(username));
        if (!raw) return DEFAULT_CHART_INDICATOR_SETTINGS;
        const parsed: unknown = JSON.parse(raw);
        const incoming = (parsed as { visible?: Record<string, unknown> } | null)?.visible;
        if (!incoming || typeof incoming !== 'object') return DEFAULT_CHART_INDICATOR_SETTINGS;
        const visible = { ...DEFAULT_CHART_INDICATOR_SETTINGS.visible };
        for (const id of CHART_INDICATOR_IDS) {
            const v = incoming[id];
            if (typeof v === 'boolean') visible[id] = v;
        }
        return { visible };
    } catch {
        return DEFAULT_CHART_INDICATOR_SETTINGS;
    }
};

/** The chart listens here, because the tool can change the choice too. */
type SettingsListener = (settings: ChartIndicatorSettings) => void;
const settingsListeners = new Set<SettingsListener>();

export const subscribeChartIndicatorSettings = (listener: SettingsListener): (() => void) => {
    settingsListeners.add(listener);
    return () => { settingsListeners.delete(listener); };
};

export const writeChartIndicatorSettings = (username: string, settings: ChartIndicatorSettings): void => {
    try { localStorage.setItem(keyFor(username), JSON.stringify(settings)); } catch { /* private mode */ }
    for (const listener of [...settingsListeners]) {
        // A listener that fails doesn't stop the others. They are told even when storing failed.
        try { listener(settings); } catch { /* a dead subscriber is not a write error */ }
    }
};
