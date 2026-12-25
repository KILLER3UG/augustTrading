/**
 * installer-smoke's "harmless" list. The first v1.12.4 release run was stopped
 * by a public CORS relay timing out (408) on a backup price request. An outside
 * relay's outage must not block a release; an error August causes still must.
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';
import * as endpoints from '../src/config/exchangeEndpoints';

const require = createRequire(import.meta.url);
const { isBenign } = require('../scripts/smoke-console.cjs') as { isBenign: (text: string) => boolean };

const failed = (status: number | string, url: string, reason = '') =>
    `Failed to load resource: the server responded with a status of ${status} (${reason}) [${url}]`;
const target = encodeURIComponent(`${endpoints.BINANCE_SPOT_REST_BASES[0]}/api/v3/klines?symbol=BTCUSDT&interval=1d&limit=60`);
// Every CORS_PROXY_* the app declares, so a relay added later must be listed too.
const RELAYS = Object.entries(endpoints)
    .filter(([name]) => name.startsWith('CORS_PROXY_'))
    .map(([, base]) => `${String(base)}?url=${target}`);

describe('installer-smoke › isBenign', () => {
    it('ignores the exact errors that stopped the first v1.12.4 release run', () => {
        assert.ok(isBenign('Failed to load resource: the server responded with a status of 408 () [https://api.allorigins.win/raw?url=https%3A%2F%2Fapi.binance.com%2Fapi%2Fv3%2Fklines%3Fsymbol%3DBTCUSDT%26interval%3D1d%26limit%3D60&t=1798204330744]'));
        assert.ok(isBenign('Failed to load resource: the server responded with a status of 408 () [https://api.allorigins.win/raw?url=https%3A%2F%2Fapi.binance.com%2Fapi%2Fv3%2Fklines%3Fsymbol%3DBTCUSDT%26interval%3D15m%26limit%3D1000&t=1798204330726]'));
    });

    it('ignores every relay the app uses being slow, busy or down', () => {
        assert.ok(RELAYS.length >= 3, 'the relays are read from exchangeEndpoints');
        for (const url of RELAYS) {
            for (const status of [408, 429, 500, 502, 503, 504, 522]) {
                assert.ok(isBenign(failed(status, url)), `${status} ${url}`);
            }
            assert.ok(isBenign(failed(504, url, 'Gateway Timeout')), `named status ${url}`);
        }
    });

    it('ignores a relay that drops the connection or answers without CORS headers', () => {
        for (const url of RELAYS) {
            for (const code of ['CONNECTION_RESET', 'CONNECTION_CLOSED', 'CONNECTION_TIMED_OUT', 'EMPTY_RESPONSE', 'CERT_DATE_INVALID', 'SSL_PROTOCOL_ERROR']) {
                assert.ok(isBenign(`Failed to load resource: net::ERR_${code} [${url}]`), `${code} ${url}`);
            }
            const spot = url.replace(target, encodeURIComponent('https://data.example/klines'));
            assert.ok(isBenign(`Access to fetch at '${spot}' from origin 'http://tauri.localhost' has been blocked by CORS policy: No 'Access-Control-Allow-Origin' header is present on the requested resource.`), spot);
        }
        assert.equal(isBenign('Failed to load resource: net::ERR_CONNECTION_RESET [http://tauri.localhost/assets/index.js]'), false);
        assert.equal(isBenign(`Failed to load resource: net::ERR_UNKNOWN_URL_SCHEME [${RELAYS[0]}]`), false);
    });

    it('still fails on a request August built wrong, even through a relay', () => {
        for (const url of RELAYS) {
            for (const status of [400, 404]) assert.equal(isBenign(failed(status, url)), false, `${status} ${url}`);
        }
    });

    it('still fails on the app’s own files and on hosts that only mention a relay', () => {
        assert.equal(isBenign(failed(408, 'http://tauri.localhost/assets/index.js')), false);
        assert.equal(isBenign(failed(500, 'http://tauri.localhost/assets/index.js')), false);
        assert.equal(isBenign(failed(503, `https://example.com/?next=${endpoints.CORS_PROXY_ALLORIGINS}`)), false);
        assert.equal(isBenign(failed(503, 'https://api.allorigins.win.example.com/raw')), false);
        assert.equal(isBenign('TypeError: Cannot read properties of undefined (reading \'map\')'), false);
        assert.equal(isBenign(`TypeError: boom ${failed(408, RELAYS[0]!)}`), false);
    });

    it('keeps ignoring an exchange that blocks the runner', () => {
        for (const status of [403, 451]) assert.ok(isBenign(failed(status, 'https://fapi.binance.com/fapi/v1/klines')));
    });
});
