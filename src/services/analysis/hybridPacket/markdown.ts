/** Small helpers for the packet's text. */

export type Cell = string | number;

const row = (cells: Cell[]): string => `| ${cells.join(' | ')} |`;

/** Empty when there are no rows. */
export const mdTable = (headers: string[], rows: Cell[][]): string => rows.length === 0 ? ''
    : [row(headers), row(headers.map(() => '---')), ...rows.map(row)].join('\n');

export const words = (code: string): string => code.replace(/_/g, ' ');

export const fmtPrice = (v: number): string => (v >= 1000 ? v.toFixed(0) : v.toFixed(2));

export const fmtMillions = (usd: number): string => `$${(usd / 1_000_000).toFixed(2)}M`;

export const fmtChange = (percent: number): string => `${percent >= 0 ? '+' : ''}${percent.toFixed(2)}%`;

export const fmtShare = (fraction: number): string => `${(fraction * 100).toFixed(0)}%`;
