/**
 * Which addresses August may send a request to: how a base URL is checked and cleaned up, which hosts are refused, and
 * how redirects are followed. Used by the app and the Vite dev proxy, so it has no imports. Rust twin:
 * `crates/august-core/src/policy.rs`. Change both, and never write such a rule at the place of the request.
 */

'use strict';
/* global URL, module */
// This file runs in Node and in the browser, so the globals it uses are named here.

// Every host check reads the address as a number, never as text. One address has many spellings, and the URL parser
// changes them: `[::ffff:127.0.0.1]` becomes `[::ffff:7f00:1]`, which no IPv4 pattern matches.

/** A dotted-quad IPv4 literal. */
const IPV4_LITERAL_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/**
 * The eight groups of an IPv6 address, or null. Handles `::`, an IPv4 ending and a zone index.
 * @param {string} host
 * @returns {number[]|null} eight hextets, most significant first
 */
function expandIpv6(host) {
    let h = String(host == null ? '' : host).trim().toLowerCase();
    if (h.startsWith('[')) h = h.slice(1);
    if (h.endsWith(']')) h = h.slice(0, -1);
    if (!h.includes(':')) return null;
    const zone = h.indexOf('%');
    if (zone >= 0) h = h.slice(0, zone);

    // An IPv4 ending becomes the last two groups. Cut it off before looking for `::`, which may stand right before it.
    const tail = [];
    const v4 = h.match(/(\d{1,3}(?:\.\d{1,3}){3})$/);
    if (v4) {
        const octets = v4[1].split('.').map(Number);
        if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
        tail.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
        h = h.slice(0, v4.index);
        // The colon before the IPv4 part belongs to neither.
        if (h.endsWith(':') && h.slice(0, -1).includes('::')) h = h.slice(0, -1);
    }

    const gap = h.indexOf('::');
    const headText = gap >= 0 ? h.slice(0, gap) : h;
    const rearText = gap >= 0 ? h.slice(gap + 2) : '';
    const wordsOf = (text) => {
        const out = [];
        for (const part of text.split(':')) {
            if (part === '') continue;
            if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
            out.push(parseInt(part, 16));
        }
        return out;
    };
    const head = wordsOf(headText);
    const rear = wordsOf(rearText);
    if (!head || !rear) return null;

    if (gap < 0) {
        // No gap: the literal must be exactly eight hextets.
        if (head.length + tail.length !== 8) return null;
        return [...head, ...tail];
    }
    const fill = 8 - head.length - rear.length - tail.length;
    if (fill < 0) return null;
    return [...head, ...new Array(fill).fill(0), ...rear, ...tail];
}

/**
 * The IPv4 address inside an IPv6 one (`::ffff:a.b.c.d` or `::a.b.c.d`), or null.
 * @param {number[]} words eight hextets
 * @returns {string|null} dotted-quad
 */
function ipv4FromIpv6(words) {
    if (!words || words.length !== 8) return null;
    const mapped = words.slice(0, 5).every((w) => w === 0) && words[5] === 0xffff;
    const compatible = words.slice(0, 6).every((w) => w === 0);
    if (!mapped && !compatible) return null;
    return `${words[6] >> 8}.${words[6] & 255}.${words[7] >> 8}.${words[7] & 255}`;
}

/**
 * The numeric address in a hostname. An IPv6 address that contains an IPv4 one sets both. A name sets neither;
 * assertSafeResolvedUrl checks where names point.
 * @param {string} hostname
 * @returns {{ipv4: string|null, ipv6: number[]|null}}
 */
function hostAddresses(hostname) {
    const bare = String(hostname == null ? '' : hostname).trim().toLowerCase()
        .replace(/^\[/, '').replace(/\]$/, '');
    if (!bare) return { ipv4: null, ipv6: null };
    const v4 = bare.match(IPV4_LITERAL_RE);
    if (v4) {
        const octets = v4.slice(1).map(Number);
        if (octets.some((n) => n > 255)) return { ipv4: null, ipv6: null };
        return { ipv4: octets.join('.'), ipv6: null };
    }
    const words = expandIpv6(bare);
    if (!words) return { ipv4: null, ipv6: null };
    return { ipv4: ipv4FromIpv6(words), ipv6: words };
}

/** Named loopback hosts accepted for plain-HTTP local model servers. */
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1', '0.0.0.0']);

const isLoopbackIp = (hostname) => /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname);
const isPrivateIp = (hostname) =>
    /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname) ||
    /^192\.168\.\d{1,3}\.\d{1,3}$/.test(hostname) ||
    /^172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(hostname);
const isLinkLocalIp = (hostname) => /^169\.254\.\d{1,3}\.\d{1,3}$/.test(hostname);
/** Private addresses of a single network link, fe80::/10. */
const isIpv6LinkLocalWords = (words) => Boolean(words) && (words[0] & 0xffc0) === 0xfe80;
/** IPv6 loopback - ::1. */
const isIpv6LoopbackWords = (words) =>
    Boolean(words) && words.slice(0, 7).every((w) => w === 0) && words[7] === 1;

/**
 * Whether the host is in 169.254.0.0/16 or fe80::/10, which are always refused, also over https. Cloud computers give
 * out their credentials at 169.254.169.254. Nobody runs a model server there: those use localhost or a home network
 * address.
 * @param {string} hostname
 * @returns {boolean}
 */
function isLinkLocalHost(hostname) {
    const { ipv4, ipv6 } = hostAddresses(hostname);
    if (ipv4) return isLinkLocalIp(ipv4);
    if (ipv6) return isIpv6LinkLocalWords(ipv6);
    return false;
}

/**
 * Whether the host is this computer or a private network, where local model servers run over plain http (Ollama, LM
 * Studio, llama.cpp). isLinkLocalHost covers the refused range.
 * @param {string} hostname
 * @returns {boolean}
 */
function isPrivateOrLoopbackHost(hostname) {
    const host = String(hostname || '').toLowerCase();
    if (!host) return false;
    if (LOCAL_HOSTS.has(host)) return true;
    const { ipv4, ipv6 } = hostAddresses(host);
    // IPv4 first, because an IPv6 address that contains one is that address. The IPv6 test is still needed for `::1`,
    // whose IPv4 part (0.0.0.1) is not local.
    if (ipv4 && (isLoopbackIp(ipv4) || isPrivateIp(ipv4))) return true;
    if (ipv6 && isIpv6LoopbackWords(ipv6)) return true;
    return false;
}

/**
 * Whether a looked-up address is private, local or otherwise reserved. The checks above see only what is written in the
 * URL; this one sees where a name points. Takes IPv4 and IPv6 text. Unreadable text gives false, because the caller has
 * refused it already.
 * @param {string} ip
 * @returns {boolean}
 */
function isPrivateOrReservedIp(ip) {
    const { ipv4, ipv6 } = hostAddresses(ip);
    // An IPv6 address that contains an IPv4 one is that address; `::` and `::1` count as 0.0.0.0/8.
    if (ipv4) {
        const [a, b] = ipv4.split('.').map(Number);
        if (a === 0) return true;                              // "this network"
        if (a === 10) return true;                             // private network
        if (a === 100 && b >= 64 && b <= 127) return true;     // shared by providers
        if (a === 127) return true;                            // this computer
        if (a === 169 && b === 254) return true;               // link-local, cloud metadata
        if (a === 172 && b >= 16 && b <= 31) return true;      // private network
        if (a === 192 && b === 168) return true;               // private network
        if (a === 198 && (b === 18 || b === 19)) return true;  // benchmarking
        if (a >= 224) return true;                             // multicast, reserved, broadcast
        return false;
    }
    if (ipv6) {
        if ((ipv6[0] & 0xfe00) === 0xfc00) return true;        // fc00::/7 unique local
        if (isIpv6LinkLocalWords(ipv6)) return true;           // fe80::/10 link-local
        if ((ipv6[0] & 0xff00) === 0xff00) return true;        // ff00::/8 multicast
        return false;
    }
    return false;
}

/** https, or plain http for this computer and its network. */
const isAllowedScheme = (url) =>
    url.protocol === 'https:' || (url.protocol === 'http:' && isPrivateOrLoopbackHost(url.hostname));

/**
 * Whether August may send requests to this URL: https, or http for a local address. No user name or password in it, and
 * never the cloud-metadata range. Also checked on every redirect. A query is allowed, because redirects use them.
 * @param {string} rawUrl
 * @returns {boolean}
 */
function isSafeProviderTargetUrl(rawUrl) {
    let parsed;
    try {
        parsed = new URL(String(rawUrl || '').trim());
    } catch {
        return false;
    }
    return !isLinkLocalHost(parsed.hostname) && isAllowedScheme(parsed) && !parsed.username && !parsed.password;
}

/**
 * Whether the URL is a model server on this computer or network, which needs no API key. An unreadable URL is not.
 * @param {string} baseUrl
 * @returns {boolean}
 */
function isLocalBaseUrl(baseUrl) {
    try {
        const parsed = new URL(String(baseUrl || '').trim());
        return isPrivateOrLoopbackHost(parsed.hostname);
    } catch {
        return false;
    }
}

/**
 * Endpoint paths removed from a base URL. People paste the full address they were given, and the path would then appear
 * twice.
 */
const PROVIDER_URL_PATH_SUFFIXES = [
    '/chat/completions',
    '/messages',
    '/responses',
    '/models',
    '/chat',
    '/completions',
];

/**
 * Check and clean a base URL: the rules above, no query or fragment, and no endpoint path. The errors are shown in
 * Settings.
 * @param {string} rawUrl
 * @returns {string} the normalized base URL (no trailing slash)
 */
function normalizeProviderUrl(rawUrl) {
    const parsed = new URL(String(rawUrl || '').trim());
    // First, with its own message: "must use HTTPS" would be wrong for a host that is never allowed.
    if (isLinkLocalHost(parsed.hostname)) {
        throw new Error('Provider URLs cannot point at a link-local address (169.254.x.x). That range includes the cloud metadata service.');
    }
    if (!isAllowedScheme(parsed)) {
        throw new Error('Provider URLs must use HTTPS. HTTP is allowed only for localhost and private LAN addresses.');
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
        throw new Error('Provider URLs cannot include credentials, query parameters, or fragments.');
    }
    parsed.pathname = parsed.pathname.replace(/\/+$/, '');
    for (const suffix of PROVIDER_URL_PATH_SUFFIXES) {
        if (parsed.pathname.endsWith(suffix)) {
            parsed.pathname = parsed.pathname.slice(0, -suffix.length).replace(/\/+$/, '');
            break;
        }
    }
    return parsed.toString().replace(/\/$/, '');
}

/** Redirects followed for one request. */
const MAX_REDIRECT_HOPS = 3;

/**
 * The DNS lookup of Node, without an import, because this file also loads in the browser. Tests pass their own
 * `lookup`.
 */
const defaultDnsLookup = async (hostname, options) => {
    // In the browser there is no `process`, and a bare name would throw.
    const proc = typeof globalThis !== 'undefined' ? globalThis.process : undefined;
    const getBuiltin = proc && typeof proc.getBuiltinModule === 'function' ? proc.getBuiltinModule : null;
    if (!getBuiltin) throw new Error('DNS resolution is not available in this runtime.');
    return getBuiltin('dns').promises.lookup(hostname, options);
};

/**
 * Look up the host and refuse it when any answer is a private address, so that a public name cannot point inward.
 * `allowLoopback` is for the trader's own model server and counts only for an address that was typed as one, such as
 * localhost or 127.0.0.1. A public name that points inward is refused anyway.
 * @param {string} rawUrl
 * @param {{lookup?: (hostname: string, options: object) => Promise<any>, allowLoopback?: boolean}} [opts]
 * @returns {Promise<{addresses: string[]}>}
 */
async function assertSafeResolvedUrl(rawUrl, opts = {}) {
    const allowLoopback = opts.allowLoopback === true;
    const lookup = typeof opts.lookup === 'function' ? opts.lookup : defaultDnsLookup;
    if (!isSafeProviderTargetUrl(rawUrl)) {
        throw new Error('Blocked: the target URL failed the provider URL policy.');
    }
    const parsed = new URL(String(rawUrl).trim());
    const host = parsed.hostname.replace(/^\[/, '').replace(/\]$/, '').toLowerCase();
    if (isLinkLocalHost(host)) {
        throw new Error('Blocked: the target is a link-local address. That range includes the cloud metadata service.');
    }
    if (isPrivateOrLoopbackHost(host)) {
        if (!allowLoopback) throw new Error('Blocked: the target is a private or loopback address.');
        return { addresses: [host] };
    }
    const answers = await lookup(host, { all: true });
    const addresses = (Array.isArray(answers) ? answers : answers ? [answers] : [])
        .map((a) => (typeof a === 'string' ? a : a && a.address))
        .filter((a) => typeof a === 'string' && a.length > 0);
    if (addresses.length === 0) throw new Error(`Blocked: "${host}" did not resolve to any address.`);
    const refused = addresses.filter(isPrivateOrReservedIp);
    if (refused.length > 0) {
        throw new Error(`Blocked: "${host}" resolves to a private or reserved address (${refused.join(', ')}).`);
    }
    return { addresses };
}

/**
 * Fetch, and check every redirect with isSafeProviderTargetUrl. A plain fetch follows redirects by itself, so a
 * provider could send the request on to an address inside the network. The number of redirects is limited. `fetcher`
 * does the real request.
 * @param {(url: string, init: object) => Promise<any>} fetcher
 * @param {string} url
 * @param {object} [init] standard fetch init (method/headers/body/signal)
 * @param {{assertTarget?: (url: string) => Promise<any>}} [opts] one more check of the first address and of every
 *        redirect, after the check above
 * @returns {Promise<any>} the final, non-redirect response
 */
async function fetchFollowingSafeRedirects(fetcher, url, init, opts) {
    const assertTarget = opts && typeof opts.assertTarget === 'function' ? opts.assertTarget : null;
    let current = String(url);
    let method = (init && init.method) || 'GET';
    let fetchInit = init;
    for (let hop = 0; ; hop++) {
        if (!isSafeProviderTargetUrl(current)) {
            throw new Error('Provider request blocked: the target URL failed the provider URL policy.');
        }
        if (assertTarget) await assertTarget(current);
        const response = await fetcher(current, { ...fetchInit, redirect: 'manual' });
        const status = response.status;
        if (status === 301 || status === 302 || status === 303 || status === 307 || status === 308) {
            const location = response.headers.get('location');
            try { if (response.body && response.body.cancel) await response.body.cancel(); } catch { /* already consumed */ }
            if (!location) return response; // redirect without Location: surface the status as-is
            if (hop >= MAX_REDIRECT_HOPS) throw new Error('Provider request exceeded the redirect limit.');
            try {
                current = new URL(location, current).toString();
            } catch {
                throw new Error('Provider request blocked: redirect target is not a valid URL.');
            }
            if ((status === 301 || status === 302 || status === 303) && method !== 'GET' && method !== 'HEAD') {
                // After 301, 302 and 303 a POST becomes a GET without a body, or it would be sent twice. 307 and 308
                // repeat it as it was.
                method = 'GET';
                fetchInit = { ...fetchInit, method: 'GET' };
                delete fetchInit.body;
            }
            continue;
        }
        return response;
    }
}

// The browser has no `module`; vite.config.ts adds the ES export there. Keep the names inline here, so that Node finds
// them as named exports.
if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
        hostAddresses,
        isPrivateOrLoopbackHost,
        isLinkLocalHost,
        isPrivateOrReservedIp,
        isSafeProviderTargetUrl,
        isLocalBaseUrl,
        normalizeProviderUrl,
        assertSafeResolvedUrl,
        fetchFollowingSafeRedirects,
        PROVIDER_URL_PATH_SUFFIXES,
        MAX_REDIRECT_HOPS,
    };
}
