/**
 * How well each provider works: calls, speed and last errors, for Settings. A provider with 3 errors within 15 minutes
 * is left out for 10 minutes, or until it works again. Only errors that remain after all retries count. Kept in memory
 * only.
 */

interface ProviderHealth {
  providerId: string;
  requestCount: number;
  /** Successful calls only, for the average time. Failed ones have no time. */
  successCount?: number;
  errorCount: number;
  rateLimitCount: number;
  lastError?: string;
  lastSuccessAt?: string;
  lastLatencyMs?: number;
  avgLatencyMs?: number;
  lastCheckedAt?: string;
  /** Timestamps of persisted errors inside the rolling window. */
  recentErrorAts?: string[];
}

/** Cooldown law: ≥3 persisted errors inside the window → benched for COOLDOWN. */
const COOLDOWN_ERROR_THRESHOLD = 3;
const COOLDOWN_WINDOW_MS = 15 * 60 * 1000;
const COOLDOWN_DURATION_MS = 10 * 60 * 1000;

const health = new Map<string, ProviderHealth>();

const entryFor = (providerId: string): ProviderHealth => {
  let entry = health.get(providerId);
  if (!entry) {
    entry = { providerId, requestCount: 0, errorCount: 0, rateLimitCount: 0, recentErrorAts: [] };
    health.set(providerId, entry);
  }
  return entry;
};

/** Drop window-expired error timestamps (mutates the entry's array). */
const pruneErrors = (entry: ProviderHealth, now = Date.now()): void => {
  if (!entry.recentErrorAts) entry.recentErrorAts = [];
  entry.recentErrorAts = entry.recentErrorAts.filter(
    ts => now - Date.parse(ts) < COOLDOWN_WINDOW_MS,
  );
};

export const recordProviderSuccess = (providerId: string, latencyMs: number): void => {
  const entry = entryFor(providerId);
  entry.requestCount++;
  entry.lastSuccessAt = new Date().toISOString();
  entry.lastLatencyMs = latencyMs;
  // The average over successful calls.
  const successes = (entry.successCount ?? 0) + 1;
  entry.successCount = successes;
  entry.avgLatencyMs = successes === 1
    ? latencyMs
    : Math.round(((entry.avgLatencyMs ?? latencyMs) * (successes - 1) + latencyMs) / successes);
  entry.lastCheckedAt = new Date().toISOString();
  // A success proves the provider is back — clear the cooldown path.
  entry.recentErrorAts = [];
};

export const recordProviderError = (providerId: string, error: unknown): void => {
  const entry = entryFor(providerId);
  entry.requestCount++;
  entry.errorCount++;
  entry.lastCheckedAt = new Date().toISOString();
  const message = error instanceof Error ? error.message : String(error ?? 'Unknown error');
  entry.lastError = message.slice(0, 200);
  if (message.includes('429') || message.toLowerCase().includes('rate limit')) {
    entry.rateLimitCount++;
  }
  // Cooldown substrate only counts errors that survived the transports'
  // own retries (persisted at this layer).
  pruneErrors(entry);
  entry.recentErrorAts!.push(new Date().toISOString());
};

/** Is the provider left out at the moment? The time counts from the last error. */
export const isProviderOnCooldown = (providerId: string, now = Date.now()): boolean => {
  const entry = health.get(providerId);
  if (!entry) return false;
  pruneErrors(entry, now);
  if ((entry.recentErrorAts?.length ?? 0) < COOLDOWN_ERROR_THRESHOLD) return false;
  const lastErrorAt = Date.parse(entry.recentErrorAts![entry.recentErrorAts!.length - 1]);
  return now - lastErrorAt < COOLDOWN_DURATION_MS;
};

/** Remaining cooldown milliseconds (0 when not benched). */

