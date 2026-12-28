export const fmtUsd = (n: number): string => {
    const abs = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return n < 0 ? `-$${abs}` : `$${abs}`;
};

export const fmtSignedUsd = (n: number): string => (n > 0 ? `+${fmtUsd(n)}` : fmtUsd(n));
