/** Which trading session is running, and the hours with the most movement (kill zones). All times are UTC. */

const SESSION_IDS = ['asian', 'london', 'new_york'] as const;

type SessionId = typeof SESSION_IDS[number];

export type TradingSession = SessionId | 'overlap' | 'off_hours';

interface SessionHours {
    name: string;
    /** First hour, and the hour after the last one. */
    start: number;
    end: number;
}

type KillZone = 'london_open' | 'london_ny_overlap';

// ── Summer time ─────────────────────────────────────────────────────────────

/** Day of the month of the nth Sunday, counted from 1. Month 0 is January. */
const nthSunday = (year: number, month: number, n: number): number =>
    1 + ((7 - new Date(Date.UTC(year, month, 1)).getUTCDay()) % 7) + (n - 1) * 7;

const lastSunday = (year: number, month: number): number => {
    const lastDay = new Date(Date.UTC(year, month + 1, 0));
    return lastDay.getUTCDate() - lastDay.getUTCDay();
};

/** From the last Sunday of March to the last Sunday of October, both at 01:00. */
const isLondonSummer = (now: Date): boolean => {
    const year = now.getUTCFullYear();
    return +now >= Date.UTC(year, 2, lastSunday(year, 2), 1) && +now < Date.UTC(year, 9, lastSunday(year, 9), 1);
};

/** From the second Sunday of March at 07:00 to the first Sunday of November at 06:00. */
const isNewYorkSummer = (now: Date): boolean => {
    const year = now.getUTCFullYear();
    return +now >= Date.UTC(year, 2, nthSunday(year, 2, 2), 7) && +now < Date.UTC(year, 10, nthSunday(year, 10, 1), 6);
};

/** The session hours on a certain day. London and New York are an hour later in winter, Tokyo never changes. */
export const getEffectiveSessions = (now: Date = new Date()): Record<SessionId, SessionHours> => {
    const london = isLondonSummer(now) ? 7 : 8;
    const newYork = isNewYorkSummer(now) ? 13 : 14;
    return {
        asian: { name: 'Asian Session', start: 0, end: 9 },
        london: { name: 'London Session', start: london, end: london + 9 },
        new_york: { name: 'New York Session', start: newYork, end: newYork + 9 },
    };
};

// ── The running session ─────────────────────────────────────────────────────

const DAY_MINUTES = 24 * 60;
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const minuteOfDay = (now: Date): number => now.getUTCHours() * 60 + now.getUTCMinutes();

const minutesUntilHour = (hour: number, minute: number): number =>
    hour * 60 > minute ? hour * 60 - minute : hour * 60 - minute + DAY_MINUTES;

const isWithin = (hour: number, { start, end }: { start: number; end: number }): boolean => hour >= start && hour < end;

/** `HH:00`. */
const formatHour = (hour: number): string => `${String(hour).padStart(2, '0')}:00`;

const runningSession = (hour: number, sessions: Record<SessionId, SessionHours>): SessionHours & { id: TradingSession } => {
    const { asian, london, new_york: newYork } = sessions;
    const overlap = { name: 'London/NY Overlap (High Volume)', start: newYork.start, end: london.end };
    if (isWithin(hour, overlap)) return { id: 'overlap', ...overlap };
    if (isWithin(hour, newYork)) return { id: 'new_york', ...newYork };
    if (isWithin(hour, london)) return { id: 'london', ...london };
    if (isWithin(hour, asian)) return { id: 'asian', ...asian };
    return { id: 'off_hours', name: 'Off Hours (Low Liquidity)', start: newYork.end, end: 0 };
};

/** The overlap also covers the New York open, and the London open covers the close of Asia. */
const killZoneAt = (hour: number, { london, new_york: newYork }: Record<SessionId, SessionHours>): KillZone | undefined => {
    if (isWithin(hour, { start: newYork.start, end: london.end })) return 'london_ny_overlap';
    if (isWithin(hour, { start: london.start, end: london.start + 2 })) return 'london_open';
    return undefined;
};

export interface SessionContext {
    currentSession: TradingSession;
    sessionName: string;
    /** `HH:MM`. */
    sessionStart: string;
    sessionEnd: string;
    minutesIntoSession: number;
    minutesToSessionEnd: number;
    nextSession: TradingSession;
    minutesToNextSession: number;
    isKillZone: boolean;
    isHighVolatilityWindow: boolean;
    killZoneType?: KillZone;
    dayOfWeek: string;
    isWeekend: boolean;
    /** Friday from 20:00. */
    isWeeklyClose: boolean;
    /** The last day of the month. */
    isMonthlyClose: boolean;
    warnings: string[];
    suggestedAction: 'optimal' | 'good' | 'caution' | 'avoid';
    volatilityExpectation: 'high' | 'medium' | 'low';
}

/** Models get this as it is, so the names and their order are part of what they read. */
export const getSessionContext = (now: Date = new Date()): SessionContext => {
    const hour = now.getUTCHours();
    const minute = minuteOfDay(now);
    const sessions = getEffectiveSessions(now);
    const session = runningSession(hour, sessions);
    const isOpen = session.id !== 'off_hours';
    const isMainSession = session.id === 'london' || session.id === 'new_york';
    const killZone = killZoneAt(hour, sessions);
    const next = SESSION_IDS.find(id => sessions[id].start * 60 > minute) ?? 'asian';

    const weekday = now.getUTCDay();
    const isWeekend = weekday === 0 || weekday === 6;
    const isWeeklyClose = weekday === 5 && hour >= 20;
    const isMonthlyClose = new Date(+now + DAY_MINUTES * 60_000).getUTCDate() === 1;

    const warnings: string[] = [];
    if (isWeekend) warnings.push('⚠️ Weekend: Low liquidity, potential gap risk');
    if (isWeeklyClose) warnings.push('⚠️ Weekly close approaching: Position sizing caution');
    if (isMonthlyClose) warnings.push('⚠️ Monthly close: Potential rebalancing flows');
    if (!isOpen) warnings.push('⚠️ Off-hours: Lower liquidity, wider spreads expected');
    if (killZone === 'london_ny_overlap') {
        warnings.push('🎯 Kill Zone Active: London/NY overlap - highest volume period');
    }

    let suggestedAction: SessionContext['suggestedAction'] = 'caution';
    if (isWeekend || !isOpen) suggestedAction = 'avoid';
    else if (killZone) suggestedAction = 'optimal';
    else if (isMainSession) suggestedAction = 'good';

    let volatilityExpectation: SessionContext['volatilityExpectation'] = 'low';
    if (killZone) volatilityExpectation = 'high';
    else if (isMainSession) volatilityExpectation = 'medium';

    return {
        currentSession: session.id,
        sessionName: session.name,
        sessionStart: formatHour(session.start),
        sessionEnd: formatHour(session.end),
        minutesIntoSession: isOpen ? minute - session.start * 60 : 0,
        minutesToSessionEnd: isOpen ? session.end * 60 - minute : 0,
        nextSession: next,
        minutesToNextSession: minutesUntilHour(sessions[next].start, minute),
        isKillZone: killZone !== undefined,
        isHighVolatilityWindow: killZone !== undefined,
        killZoneType: killZone,
        dayOfWeek: WEEKDAYS[weekday],
        isWeekend,
        isWeeklyClose,
        isMonthlyClose,
        warnings,
        suggestedAction,
        volatilityExpectation,
    };
};

// ── All sessions ────────────────────────────────────────────────────────────

export interface SessionStatus {
    id: SessionId;
    name: string;
    isOpen: boolean;
    /** 0 while it is open. */
    opensInMinutes: number;
    /** 0 while it is closed. */
    closesInMinutes: number;
    utcStart: number;
    utcEnd: number;
    /** How much this session usually moves. */
    volatility: 'High' | 'Medium' | 'Low';
}

const USUAL_VOLATILITY = { asian: 'Low', london: 'Medium', new_york: 'High' } as const;

/** Open sessions first, then the one that opens next. */
export const getAllSessionsStatus = (now: Date = new Date()): SessionStatus[] => {
    const minute = minuteOfDay(now);
    const sessions = getEffectiveSessions(now);
    return SESSION_IDS.map((id): SessionStatus => {
        const { name, start, end } = sessions[id];
        const isOpen = isWithin(now.getUTCHours(), { start, end });
        return {
            id,
            name,
            isOpen,
            opensInMinutes: isOpen ? 0 : minutesUntilHour(start, minute),
            closesInMinutes: isOpen ? end * 60 - minute : 0,
            utcStart: start,
            utcEnd: end,
            volatility: USUAL_VOLATILITY[id],
        };
    }).sort((a, b) => a.opensInMinutes - b.opensInMinutes);
};
