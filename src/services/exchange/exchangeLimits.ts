/**
 * exchangeLimits — the caps on a real exchange connection, as values a risk
 * card can name: risk %, leverage, position size and whether it may be used.
 *
 * The narrow door between a PROPOSAL and the exchange vault. It never sees or
 * takes a key, a secret, a passphrase, the venue or the demo/live mode, and it
 * cannot place, preview or cancel an order. `saveExchangeLimit` is called by
 * the trader's confirm on the risk card (`hooks/useRiskChangeHandlers`) and
 * nowhere else; an agent reaches only the reads.
 */
import type { ExchangeConnectionMeta } from '../../types/exchange';
import { getCachedExchangeConnections, listExchangeConnections, saveExchangeConnection } from './ExchangeService';

type ExchangeLimitField = 'enabled' | 'maxRiskPct' | 'maxLeverage' | 'maxNotionalUsd';
export type ExchangeLimitTarget = `exchange.${string}.${ExchangeLimitField}`;

/** The bounds mirror `clamp_*` in crates/august-runtime/src/exchange/vault.rs. */
export const EXCHANGE_LIMIT_FIELDS: Readonly<Record<ExchangeLimitField, { label: string; min?: number; max?: number; integer?: boolean }>> = {
    enabled: { label: 'real orders allowed' },
    maxRiskPct: { label: 'max risk per real trade (%)', min: 0.1, max: 10 },
    maxLeverage: { label: 'max real leverage (×)', min: 1, max: 50, integer: true },
    maxNotionalUsd: { label: 'max real position size (USD)', min: 5, max: 250_000 },
};

const parse = (target: string): { id: string; field: ExchangeLimitField } | null => {
    const m = /^exchange\.(.+)\.([A-Za-z]+)$/.exec(target);
    return m && Object.hasOwn(EXCHANGE_LIMIT_FIELDS, m[2]) ? { id: m[1], field: m[2] as ExchangeLimitField } : null;
};

export const isExchangeLimitTarget = (target: unknown): target is ExchangeLimitTarget =>
    typeof target === 'string' && parse(target) !== null;

export const exchangeLimitField = (target: ExchangeLimitTarget): ExchangeLimitField =>
    (parse(target) as { field: ExchangeLimitField }).field;

const valueOf = (conn: ExchangeConnectionMeta, field: ExchangeLimitField): number | string =>
    field === 'enabled' ? (conn.enabled ? 'on' : 'off') : conn[field];

/** The value in force, from the last list the vault answered with. */
export const cachedExchangeLimit = (target: ExchangeLimitTarget): number | string | undefined => {
    const at = parse(target);
    const conn = at && getCachedExchangeConnections().find(c => c.id === at.id);
    return at && conn ? valueOf(conn, at.field) : undefined;
};

export const exchangeLimitLabel = (target: ExchangeLimitTarget): string => {
    const at = parse(target);
    const conn = getCachedExchangeConnections().find(c => c.id === at?.id);
    return `${conn ? `${conn.label} (${conn.mode}): ` : ''}${EXCHANGE_LIMIT_FIELDS[exchangeLimitField(target)].label}`;
};

/** Ask the vault for the current caps. Empty where there is no desktop vault. */
export const loadExchangeLimits = async (): Promise<Array<{ target: ExchangeLimitTarget; value: number | string }>> =>
    (await listExchangeConnections()).flatMap(conn => (Object.keys(EXCHANGE_LIMIT_FIELDS) as ExchangeLimitField[])
        .map(field => ({ target: `exchange.${conn.id}.${field}` as const, value: valueOf(conn, field) })));

/** The trader's confirm: write ONE cap, keeping the keys and every other field. */
export const saveExchangeLimit = async (target: ExchangeLimitTarget, value: number | string): Promise<void> => {
    const at = parse(target);
    const conn = at && (await listExchangeConnections()).find(c => c.id === at.id);
    if (!at || !conn) throw new Error('that exchange connection is no longer in August');
    const saved = await saveExchangeConnection({
        id: conn.id, venue: conn.venue, mode: conn.mode,
        [at.field]: at.field === 'enabled' ? value === 'on' : value,
    });
    const now = valueOf(saved, at.field);
    if (now !== value) throw new Error(`the exchange vault kept ${String(now)}`);
};
