/**
 * Logs only during development. Use it instead of `console.log`, which eslint forbids here; warnings and errors go to
 * the console directly. The `?.` is needed because tests run without `import.meta.env`.
 */
export const devLog = (...args: unknown[]): void => {
    // eslint-disable-next-line no-console -- the single sanctioned console.log
    if (import.meta.env?.DEV) console.log(...args);
};
