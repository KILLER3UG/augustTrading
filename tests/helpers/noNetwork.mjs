/**
 * Loaded before every unit test (`npm run test:fast`): an outside address is
 * unreachable. A test that needs live data fails here, on every machine, and not
 * only on a CI runner the exchange happens to refuse.
 *
 * It must load first. `marketData/binanceFetch.ts` binds `fetch` when it is imported, so a
 * stub put on `globalThis` later never reaches it: use its test hooks instead.
 */
const realFetch = globalThis.fetch;
const LOCAL = /^(data:|blob:|file:|https?:\/\/(127\.0\.0\.1|localhost|\[::1\])([:/]|$))/i;

globalThis.fetch = async (input, init) => {
    const url = String(input?.url ?? input);
    if (LOCAL.test(url)) return realFetch(input, init);
    throw new TypeError(`fetch failed: unit tests have no network (${url.slice(0, 80)})`);
};

// Nor a live price feed: a test that wants one brings its own.
globalThis.WebSocket = undefined;
