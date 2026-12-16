/**
 * devLog — the one dev-only console line.
 *
 * A trace line is useful while building and noise in the installed app, so a
 * `console.log` in `src/` goes through here and prints only under the Vite dev
 * server. `console.warn` / `console.error` are NOT routed here: a genuine
 * fault must surface in every build. `eslint.config.js` bans a raw
 * `console.log` in `src/` so a new one cannot bypass this.
 *
 * `import.meta.env?.DEV` keeps the optional chain on purpose: the contract
 * suite and the benches load this code under Node, where `import.meta.env`
 * is undefined — there the line is silent instead of a crash.
 */
export const devLog = (...args: unknown[]): void => {
    // eslint-disable-next-line no-console -- the single sanctioned console.log
    if (import.meta.env?.DEV) console.log(...args);
};
