/** Makes a text safe to use inside a RegExp. Always use this one. */
export const escapeRegExp = (value: string): string =>
    value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
