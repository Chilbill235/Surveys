/**
 * Crypto spot prices for the casino's ticker and converter.
 *
 * One upstream call every 90 seconds, shared by every visitor, rather than one per browser
 * per few seconds. The browser was never the right place to fan out to a price API: with a
 * hundred players watching, that is a hundred calls a minute to a service that rate-limits
 * by IP, and the first thing to break is the ticker everybody is looking at.
 *
 * A failed refresh keeps the previous snapshot instead of blanking the ticker, and the very
 * first failure falls back to a small, clearly-labelled reference table. Prices are display
 * only -- nothing credits, debits or settles at these numbers.
 */

const COIN_IDS = {
    BTC: 'bitcoin',
    ETH: 'ethereum',
    LTC: 'litecoin',
    BCH: 'bitcoin-cash',
    SOL: 'solana',
    DOGE: 'dogecoin',
    XRP: 'ripple',
    ADA: 'cardano',
    AVAX: 'avalanche-2',
    BNB: 'binancecoin',
    DOT: 'polkadot',
    POL: 'matic-network',
    TON: 'the-open-network',
    TRX: 'tron',
    USDC: 'usd-coin',
    USDT: 'tether'
};

const CACHE_MS = 90_000;
const TIMEOUT_MS = 6_000;

const FALLBACK = {
    BTC: 96000, ETH: 3400, LTC: 105, BCH: 460, SOL: 190, DOGE: 0.32,
    XRP: 2.2, ADA: 0.9, AVAX: 36, BNB: 640, DOT: 7.2, POL: 0.5,
    TON: 5.4, TRX: 0.25, USDC: 1, USDT: 1
};

let cached = null;
let cachedAt = 0;
let inFlight = null;

function snapshotFrom(prices, source) {
    const assets = {};
    for (const [code, price] of Object.entries(prices)) {
        const value = Number(price);
        if (Number.isFinite(value) && value > 0) assets[code] = value;
    }
    return { assets, source, updatedAt: new Date().toISOString() };
}

async function fetchUpstream() {
    const ids = Object.values(COIN_IDS).join(',');
    const url = `https://api.coingecko.com/api/v3/simple/price?ids=${ids}&vs_currencies=usd`;
    const response = await fetch(url, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    if (!response.ok) throw new Error(`Price feed answered ${response.status}`);
    const payload = await response.json();
    const prices = {};
    for (const [code, id] of Object.entries(COIN_IDS)) {
        const price = payload?.[id]?.usd;
        if (Number.isFinite(Number(price)) && Number(price) > 0) prices[code] = Number(price);
    }
    if (Object.keys(prices).length === 0) throw new Error('Price feed returned no prices');
    return snapshotFrom(prices, 'coingecko');
}

async function getPrices() {
    const now = Date.now();
    if (cached && now - cachedAt < CACHE_MS) return cached;
    if (inFlight) return inFlight;

    inFlight = (async () => {
        try {
            const fresh = await fetchUpstream();
            cached = fresh;
            cachedAt = Date.now();
            return fresh;
        } catch (error) {
            // Keep serving the previous snapshot if there is one. A ticker that freezes is a
            // better signal than one that disappears.
            if (cached) return cached;
            cached = snapshotFrom(FALLBACK, 'reference');
            cachedAt = Date.now() - CACHE_MS + 15_000;
            return cached;
        } finally {
            inFlight = null;
        }
    })();
    return inFlight;
}

module.exports = { getPrices, COIN_IDS, CACHE_MS };
