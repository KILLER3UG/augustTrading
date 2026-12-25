/**
 * smoke-console — which console errors installer-smoke may ignore.
 *
 * The packaged app boots against live market data, so a refused or slow outside
 * host prints an error that says nothing about August. Only those are listed;
 * everything else fails the release. tests/smokeConsole.test.ts pins both sides.
 */
'use strict';

// The public CORS relays behind the last spot-kline fallback
// (exchangeEndpoints.ts › CORS_PROXY_*) refusing, timing out or being down.
// 400 and 404 stay fatal: they can mean August built the request wrong.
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
    // Exchanges geo-block GitHub's US runners (Binance answers 403/451); a
    // refused market-data host is the runner's network, not an app defect.
    /^Failed to load resource: the server responded with a status of 4(?:03|51) \(\) \[https:\/\/[^\]]*(?:binance|bybit|okx|coingecko|deribit|coinbase|kraken)[^\]]*\]$/i,
    ...RELAY_OUTAGE_PATTERNS,
];
const isBenign = (text) => BENIGN_CONSOLE_PATTERNS.some((pattern) => pattern.test(text));

module.exports = { isBenign };
