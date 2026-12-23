/** Room for the rows in one tool answer. The tool-result budget is 12k
 *  characters, and over it the shaper drops whole fields, the rows included. */
export const ROWS_CHAR_CAP = 9_000;

/** The first rows that fit, and how many did not. */
export const fitRows = <T>(rows: readonly T[], limit = rows.length, room = ROWS_CHAR_CAP): { rows: T[]; notListed: number } => {
    const out: T[] = [];
    let left = room;
    for (const row of rows.slice(0, limit)) {
        left -= JSON.stringify(row).length + 1;
        if (left < 0) break;
        out.push(row);
    }
    return { rows: out, notListed: rows.length - out.length };
};
