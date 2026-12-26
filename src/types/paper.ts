/**
 * Entry-time market, sizing, and microstructure snapshot for a paper trade.
 * Strictly knowable AT DECISION / FILL TIME — zero post-entry or outcome fields
 * belong here so ML/fine-tuning pipelines never suffer label leakage.
 */
export interface PaperEntryContext {
  orderType: 'market' | 'limit';
  entryFillSource?: 'order_book' | 'spread_fallback' | 'price_fallback' | 'limit_maker';
  bestBid?: number;
  bestAsk?: number;
  spreadBps?: number;
  markPriceAtEntry?: number;
  basisBps?: number;
  fundingRateAtEntry?: number;
  entrySlippageBps?: number;
  notionalUsd?: number;
  initialQty?: number;
  marginUsd?: number;
  riskUsd?: number;
  accountEquityAtEntryUsd?: number;
  riskPctOfEquity?: number;
  openPositionsAtEntry?: number;
  initialStopLoss?: number;
  initialTakeProfits?: number[];
  initialPlannedRr?: number;
  stopDistancePct?: number;
  regime?: string;
  regimesByTf?: Partial<Record<'15m' | '1h' | '4h', string>>;
  spotVsPerp?: string;
  replayBaseRate?: { sampleCount: number; winRate: number; expectancyR: number };
  orderCreatedAt?: number;
  sessionUtc: 'asia' | 'london' | 'ny' | 'overlap';
  entryHourUtc: number;
  entryDayOfWeekUtc: number;
}
