/**
 * smoke-console: the console errors that installer-smoke may ignore. Only errors of outside hosts are listed, and any
 * other fails the release. tests/smokeConsole.test.ts checks both sides.
 */
'use strict';

// The public relays used as the last source of spot candles (exchangeEndpoints.ts › CORS_PROXY_*), refusing or down.
// 400 and 404 still fail, because August may have built a wrong request.
const RELAY = String.raw`https:\/\/(?:api\.allorigins\.win|corsproxy\.io|api\.codetabs\.com)\/`;
const RELAY_OUTAGE_PATTERNS = [
    new RegExp(String.raw`^Failed to load resource: the server responded with a status of (?:403|408|429|451|5\d\d) \([^)]*\) \[${RELAY}[^\]]*\]$`),
    new RegExp(String.raw`^Failed to load resource: net::ERR_(?:CONNECTION|CERT|SSL|EMPTY_RESPONSE|HTTP2|QUIC|ADDRESS_UNREACHABLE)\w* \[${RELAY}[^\]]*\]$`),
    new RegExp(String.raw`^Access to fetch at '${RELAY}[^']*' from origin '[^']*' has been blocked by CORS policy: `),
];

const BENIGN_CONSOLE_PATTERNS = [
    /fapi[12]?\.binance\.com.*(?:CORS|ERR_FAILED)/i,
    /data-api\.binance\.vision.*(?:CORS|ERR_FAILED)/i,
    /net::ERR_(?:FAILED|ABORTED|CONNECTION_REFUSED|TIMED_OUT|INTERNET_DISCONNECTED|BLOCKED_BY_CLIENT|NAME_NOT_RESOLVED)/i,
    /^Failed to load resource: net::ERR_(?:FAILED|BLOCKED_BY_CLIENT)$/,
    /Blocked by client/i,
    /^All fetch attempts failed for /i,
    /^WebSocket connection to '(?:wss?|https?):\/\/[^']+'.* failed:/i,
    /^Failed to fetch futures ticker for /i,
    // Exchanges block GitHub's computers in the US (Binance answers 403 or 451).
    /^Failed to load resource: the server responded with a status of 4(?:03|51) \(\) \[https:\/\/[^\]]*(?:binance|bybit|okx|coingecko|deribit|coinbase|kraken)[^\]]*\]$/i,
    ...RELAY_OUTAGE_PATTERNS,
];
const isBenign = (text) => BENIGN_CONSOLE_PATTERNS.some((pattern) => pattern.test(text));

module.exports = { isBenign };
