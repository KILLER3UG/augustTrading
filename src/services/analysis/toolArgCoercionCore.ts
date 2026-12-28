/**
 * Accepts tool arguments that a model wrote slightly differently, such as `stopLoss` for `stop_loss` or "1,000" for
 * 1000. It never hides a real mistake: a negative price stays negative and is refused later.
 */

interface CoercedToolArgsResult {
    args: Record<string, unknown>;
    /** What was changed, for the log. */
    coercions: string[];
}

interface TypedRepairRejectionInput {
    tool: string;
    errorCode: string;
    field?: string;
    expectedConstraint: string;
    repairHint: string;
    autoRepairRemaining: number;
    message?: string;
}

interface TypedRepairRejectionPayload {
    ok: false;
    kind: 'typed_repair_rejection';
    tool: string;
    errorCode: string;
    field?: string;
    expectedConstraint: string;
    repairHint: string;
    autoRepairRemaining: number;
    message: string;
}

interface CoercionAuditRecord {
    tool: string;
    coercions: string[];
    at: number;
}

const MAX_AUDIT_RECORDS = 100;
const coercionAuditLog: CoercionAuditRecord[] = [];

/** Logs what was changed. The chat doesn't show it. */
export const recordCoercionAudit = (tool: string, coercions: readonly string[], nowMs = Date.now()): void => {
    if (!coercions.length) return;
    coercionAuditLog.push({ tool, coercions: [...coercions], at: nowMs });
    if (coercionAuditLog.length > MAX_AUDIT_RECORDS) {
        coercionAuditLog.splice(0, coercionAuditLog.length - MAX_AUDIT_RECORDS);
    }
};

export const getCoercionAuditLog = (): readonly CoercionAuditRecord[] => coercionAuditLog;

export const resetCoercionAuditForTests = (): void => {
    coercionAuditLog.length = 0;
};

/** Removes a comma right before `}` or `]`, but not inside a quoted text. */
const stripTrailingCommasOutsideStrings = (input: string): string => {
    let out = '';
    let inString = false;
    let escaped = false;
    for (let i = 0; i < input.length; i += 1) {
        const ch = input[i];
        if (inString) {
            out += ch;
            if (escaped) {
                escaped = false;
            } else if (ch === '\\') {
                escaped = true;
            } else if (ch === '"') {
                inString = false;
            }
            continue;
        }
        if (ch === '"') {
            inString = true;
            out += ch;
            continue;
        }
        if (ch === ',') {
            let j = i + 1;
            while (j < input.length && /\s/.test(input[j])) j += 1;
            if (j < input.length && (input[j] === '}' || input[j] === ']')) {
                continue;
            }
        }
        out += ch;
    }
    return out;
};

/** Removes a surrounding code block (```json … ```) and trailing commas. */
export const stripJsonMarkdownFences = (raw: string): string => {
    let text = String(raw ?? '').trim();
    if (!text) return '';
    const fenced = /^```(?:json|jsonc|js|javascript|ts)?\s*\r?\n?([\s\S]*?)\r?\n?```$/i.exec(text);
    if (fenced) {
        text = fenced[1].trim();
    } else if (text.startsWith('```')) {
        text = text.replace(/^```[a-z0-9_-]*\s*/i, '').replace(/\s*```$/i, '').trim();
    }
    return stripTrailingCommasOutsideStrings(text);
};

/** Parses the text of a JSON object, or returns null. Another JSON value comes back as `{ value }`. */
export const parseTolerantJsonObject = (raw: string): Record<string, unknown> | null => {
    const cleaned = stripJsonMarkdownFences(raw);
    if (!cleaned) return null;
    try {
        const parsed: unknown = JSON.parse(cleaned);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed as Record<string, unknown>;
        }
        return { value: parsed };
    } catch {
        return null;
    }
};

/** JSON with sorted keys, so that the same arguments always give the same text. */
export const canonicalizeArgsForHash = (value: unknown): string => {
    const normalize = (v: unknown): unknown => {
        if (v === null || v === undefined) return null;
        if (typeof v === 'number') return Number.isFinite(v) ? v : String(v);
        if (typeof v !== 'object') return v;
        if (Array.isArray(v)) return v.map(normalize);
        const sorted: Record<string, unknown> = {};
        const entries = Object.entries(v as Record<string, unknown>)
            .filter(([, val]) => val !== undefined)
            .sort(([a], [b]) => a.localeCompare(b));
        for (const [k, val] of entries) {
            sorted[k] = normalize(val);
        }
        return sorted;
    };
    try {
        return JSON.stringify(normalize(value));
    } catch {
        return String(value ?? '');
    }
};

const PLAIN_NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;
/** With commas between the thousands. */
const GROUPED_NUMBER = /^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/;

const parseFiniteNumericString = (v: unknown): number | undefined => {
    if (typeof v !== 'string') return undefined;
    const trimmed = v.trim();
    if (!trimmed) return undefined;
    if (PLAIN_NUMBER.test(trimmed)) {
        const n = Number(trimmed);
        return Number.isFinite(n) ? n : undefined;
    }
    if (GROUPED_NUMBER.test(trimmed)) {
        const n = Number(trimmed.replace(/,/g, ''));
        return Number.isFinite(n) ? n : undefined;
    }
    return undefined;
};

const applyAliases = (
    out: Record<string, unknown>,
    aliases: ReadonlyArray<readonly [from: string, to: string]>,
    coercions: string[],
): void => {
    for (const [from, to] of aliases) {
        if (out[to] === undefined && out[from] !== undefined) {
            out[to] = out[from];
            delete out[from];
            coercions.push(`alias:${from}->${to}`);
        }
    }
};

const coerceNumericFields = (
    out: Record<string, unknown>,
    fields: readonly string[],
    coercions: string[],
): void => {
    for (const field of fields) {
        const val = out[field];
        if (typeof val === 'string') {
            const parsed = parseFiniteNumericString(val);
            if (parsed !== undefined) {
                out[field] = parsed;
                coercions.push(`string->number:${field}`);
            }
        }
    }
};

const coerceNumberArrayField = (
    out: Record<string, unknown>,
    field: string,
    coercions: string[],
): void => {
    const val = out[field];
    if (val === undefined || val === null) return;
    if (typeof val === 'number' && Number.isFinite(val)) {
        out[field] = [val];
        coercions.push(`scalar->array:${field}`);
        return;
    }
    if (typeof val === 'string') {
        const parsed = parseFiniteNumericString(val);
        if (parsed !== undefined) {
            out[field] = [parsed];
            coercions.push(`scalar_string->array:${field}`);
        }
        return;
    }
    if (Array.isArray(val)) {
        let changed = false;
        const next = val.map(item => {
            if (typeof item === 'string') {
                const parsed = parseFiniteNumericString(item);
                if (parsed !== undefined) {
                    changed = true;
                    return parsed;
                }
            }
            return item;
        });
        if (changed) {
            out[field] = next;
            coercions.push(`string_items->numbers:${field}`);
        }
    }
};

interface ArgumentRules {
    /** Other spellings, and the name that the tool uses. The first one that is present wins. */
    aliases: ReadonlyArray<readonly [from: string, to: string]>;
    numbers: readonly string[];
    /** Lists of numbers. A single number becomes a list of one. */
    numberLists: readonly string[];
    /** The field that says long or short, and how the tool spells the two. */
    side?: { field: string; long: string; short: string };
}

const ARGUMENT_RULES: Readonly<Record<string, ArgumentRules>> = {
    present_trade: {
        aliases: [
            ['stop_loss', 'stopLoss'],
            ['take_profits', 'takeProfits'],
            ['risk_pct', 'riskPct'],
            ['skill_slug', 'skillSlug'],
            ['entry_price', 'entry'],
            ['entryPrice', 'entry'],
        ],
        numbers: ['entry', 'stopLoss', 'riskPct'],
        numberLists: ['takeProfits'],
        side: { field: 'direction', long: 'Long', short: 'Short' },
    },
    paper_order: {
        aliases: [
            ['entryPrice', 'entry_price'],
            ['entry', 'entry_price'],
            ['stopLoss', 'stop_loss'],
            ['takeProfits', 'take_profits'],
            ['riskPct', 'risk_pct'],
            ['notionalUsd', 'notional_usd'],
            ['positionId', 'position_id'],
            ['orderId', 'order_id'],
            ['skillSlug', 'skill_slug'],
            ['cancelIf', 'cancel_if'],
            ['closeReason', 'close_reason'],
            ['closePct', 'close_pct'],
            ['profitFade', 'profit_fade'],
            ['candleInvalidation', 'candle_invalidation'],
            ['overrideGates', 'override_gates'],
        ],
        numbers: ['entry_price', 'stop_loss', 'risk_pct', 'notional_usd', 'leverage', 'close_pct'],
        numberLists: ['take_profits'],
        side: { field: 'side', long: 'long', short: 'short' },
    },
    trade_math: {
        aliases: [
            ['stopLoss', 'stop_loss'],
            ['takeProfits', 'take_profits'],
            ['entryPrice', 'entry'],
            ['entry_price', 'entry'],
            ['tpWeights', 'tp_weights'],
            ['equityUsd', 'equity_usd'],
            ['riskPercent', 'risk_percent'],
            ['expectedHoldHours', 'expected_hold_hours'],
        ],
        numbers: ['entry', 'stop_loss', 'equity_usd', 'risk_percent', 'leverage', 'expected_hold_hours'],
        numberLists: ['take_profits', 'tp_weights'],
    },
};

const coerceSide = (
    out: Record<string, unknown>,
    side: NonNullable<ArgumentRules['side']>,
    coercions: string[],
): void => {
    const value = out[side.field];
    if (typeof value !== 'string') return;
    const word = value.trim().toLowerCase();
    if (word !== 'long' && word !== 'short') return;
    if (value === side[word]) return;
    out[side.field] = side[word];
    coercions.push(`case:${side.field}->${side[word]}`);
};

/** Returns the arguments in the form that the tool expects. `rawArgs` itself is not changed. */
export const coerceToolArguments = (
    toolName: string,
    rawArgs: Record<string, unknown> | null | undefined,
): CoercedToolArgsResult => {
    const out: Record<string, unknown> = rawArgs && typeof rawArgs === 'object' ? { ...rawArgs } : {};
    const coercions: string[] = [];
    const rules = Object.hasOwn(ARGUMENT_RULES, toolName) ? ARGUMENT_RULES[toolName] : undefined;
    if (rules) {
        applyAliases(out, rules.aliases, coercions);
        coerceNumericFields(out, rules.numbers, coercions);
        for (const field of rules.numberLists) coerceNumberArrayField(out, field, coercions);
        if (rules.side) coerceSide(out, rules.side, coercions);
    }
    return { args: out, coercions };
};

/** The answer to a call with a wrong argument, as JSON: what is wrong, how to fix it and how many tries are left. */
export const formatTypedRepairRejection = (input: TypedRepairRejectionInput): string => {
    const remaining = Math.max(0, Math.floor(input.autoRepairRemaining));
    const repairHint = remaining > 0
        ? input.repairHint
        : 'Auto-repair budget exhausted for this turn (autoRepairRemaining=0). Do NOT retry this tool — synthesize your verdict or Wait/decline_trade from verified data.';
    const payload: TypedRepairRejectionPayload = {
        ok: false,
        kind: 'typed_repair_rejection',
        tool: input.tool,
        errorCode: input.errorCode,
        ...(input.field ? { field: input.field } : {}),
        expectedConstraint: input.expectedConstraint,
        repairHint,
        autoRepairRemaining: remaining,
        message: input.message ?? `${input.tool} rejected: ${input.expectedConstraint}`,
    };
    return JSON.stringify(payload);
};

/** Puts the number of tries left into an answer from `formatTypedRepairRejection`. Other text stays as it is. */
export const stampAutoRepairBudgetOnRejection = (
    content: string,
    autoRepairRemaining: number,
): { content: string; isTypedRepair: boolean } => {
    const rewrite = (jsonText: string): string | null => {
        try {
            const parsed = JSON.parse(jsonText) as Partial<TypedRepairRejectionPayload> | null;
            if (!parsed || parsed.kind !== 'typed_repair_rejection' || typeof parsed.tool !== 'string') {
                return null;
            }
            const remaining = Math.max(0, Math.floor(autoRepairRemaining));
            return formatTypedRepairRejection({
                tool: parsed.tool,
                errorCode: parsed.errorCode ?? 'validation_failed',
                field: parsed.field,
                expectedConstraint: parsed.expectedConstraint ?? 'valid arguments',
                repairHint: parsed.repairHint ?? 'Fix the invalid field and retry once.',
                autoRepairRemaining: remaining,
                message: parsed.message,
            });
        } catch {
            return null;
        }
    };
    const direct = rewrite(content);
    if (direct !== null) return { content: direct, isTypedRepair: true };
    // Some answers have a line of text in front of the JSON.
    const idx = content.indexOf('\n{');
    if (idx > 0) {
        const prefix = content.slice(0, idx);
        const tail = rewrite(content.slice(idx + 1));
        if (tail !== null) return { content: `${prefix}\n${tail}`, isTypedRepair: true };
    }
    return { content, isTypedRepair: false };
};
