// Crypto Icons - brand artwork for coins and the chains they move on.
//
// The artwork lives in `/crypto/*.svg` rather than in this file. It used to be a map of
// hand-drawn inline SVGs that only approximated each logo -- a bar chart for Ethereum, a circle
// for Litecoin -- so the wallet and the cashier showed placeholder shapes next to real coin
// names. These are the published brand marks, served as files so the browser can cache them and
// so the same icon is used by the balance list, the pickers, and the receipt.
//
// The map is deliberately small and explicit: a code with no file falls back to a coloured
// monogram, which is a better failure than showing one coin's logo for another.

/** Full names and brand colours, keyed by the ticker the API uses. */
const CURRENCY_META = {
    BTC: { label: 'Bitcoin', symbol: 'BTC', color: '#F7931A' },
    ETH: { label: 'Ethereum', symbol: 'ETH', color: '#627EEA' },
    LTC: { label: 'Litecoin', symbol: 'LTC', color: '#BFBBBB' },
    BCH: { label: 'Bitcoin Cash', symbol: 'BCH', color: '#8DC351' },
    SOL: { label: 'Solana', symbol: 'SOL', color: '#9945FF' },
    DOGE: { label: 'Dogecoin', symbol: 'DOGE', color: '#C2A633' },
    XRP: { label: 'XRP', symbol: 'XRP', color: '#23292F' },
    ADA: { label: 'Cardano', symbol: 'ADA', color: '#0033AD' },
    AVAX: { label: 'Avalanche', symbol: 'AVAX', color: '#E84142' },
    BNB: { label: 'BNB', symbol: 'BNB', color: '#F3BA2F' },
    DOT: { label: 'Polkadot', symbol: 'DOT', color: '#E6007A' },
    POL: { label: 'Polygon', symbol: 'POL', color: '#8247E5' },
    MATIC: { label: 'Polygon', symbol: 'MATIC', color: '#8247E5' },
    TON: { label: 'Toncoin', symbol: 'TON', color: '#0098EA' },
    TRX: { label: 'TRON', symbol: 'TRX', color: '#FF060A' },
    USDC: { label: 'USD Coin', symbol: 'USDC', color: '#2775CA' },
    USDT: { label: 'Tether', symbol: 'USDT', color: '#26A17B' }
};

/**
 * Ticker to artwork file.
 *
 * POL and MATIC are the same chain and the same mark, so both point at `matic.svg`; the file is
 * named after the artwork, not after whichever spelling the provider happens to send today.
 */
const COIN_FILES = {
    BTC: 'btc',
    ETH: 'eth',
    LTC: 'ltc',
    BCH: 'bch',
    SOL: 'sol',
    DOGE: 'doge',
    XRP: 'xrp',
    ADA: 'ada',
    AVAX: 'avax',
    BNB: 'bnb',
    DOT: 'dot',
    POL: 'matic',
    MATIC: 'matic',
    TON: 'ton',
    TRX: 'trx',
    USDC: 'usdc',
    USDT: 'usdt'
};

/** Chain identifiers used by the payout catalogue, mapped to the mark for that chain. */
const NETWORK_FILES = {
    bitcoin: 'btc',
    ethereum: 'eth',
    tron: 'trx',
    polygon: 'matic',
    bsc: 'bnb',
    'bnb-smart-chain': 'bnb',
    litecoin: 'ltc',
    'bitcoin-cash': 'bch',
    solana: 'sol',
    dogecoin: 'doge',
    ripple: 'xrp',
    ton: 'ton',
    cardano: 'ada',
    avalanche: 'avax',
    polkadot: 'dot'
};

/**
 * The ticker a code ultimately refers to.
 *
 * The deposit catalogue uses bare tickers, but provider spellings such as `usdttrc20` reach the
 * browser through older rows and cached responses. Reducing those to the token they start with
 * means a USDT-on-TRON deposit still shows the Tether mark instead of a grey monogram.
 */
function resolveCode(code) {
    const upper = String(code || '').trim().toUpperCase();
    if (!upper) return '';
    if (CURRENCY_META[upper] || COIN_FILES[upper]) return upper;
    const composite = upper.match(/^(USDT|USDC|BTC|ETH)([A-Z0-9]+)$/);
    if (composite) return composite[1];
    return upper;
}

function getCurrencyMeta(code) {
    const resolved = resolveCode(code);
    const meta = CURRENCY_META[resolved];
    if (meta) return { ...meta, code: resolved };
    return { label: String(code || ''), symbol: String(code || '').toUpperCase(), color: '#6B7280', code: resolved };
}

/** `/crypto/bitcoin.svg` for `BTC`, or null when there is no artwork for the code. */
function getCryptoIconUrl(code) {
    const file = COIN_FILES[resolveCode(code)];
    return file ? `/crypto/${file}.svg` : null;
}

/** The chain mark for a payout network identifier such as `ethereum` or `bitcoin-cash`. */
function getNetworkIconUrl(code) {
    const key = String(code || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    if (!key) return null;
    if (NETWORK_FILES[key]) return `/crypto/${NETWORK_FILES[key]}.svg`;
    // A provider may name a network `ethereum-erc20` or `tron-trc20`; the chain is the first
    // segment, and that is the part the icon belongs to.
    const head = key.split('-')[0];
    if (NETWORK_FILES[head]) return `/crypto/${NETWORK_FILES[head]}.svg`;
    return getCryptoIconUrl(head);
}

/** Deterministic colour for a monogram when a code has no artwork. */
function getDeterministicColor(str) {
    let hash = 0;
    const text = String(str || '');
    for (let i = 0; i < text.length; i += 1) {
        hash = text.charCodeAt(i) + ((hash << 5) - hash);
    }
    const colors = [
        '#F7931A', '#627EEA', '#BFBBBB', '#8DC351', '#9945FF',
        '#C2A633', '#23292F', '#0033AD', '#E84142', '#F3BA2F',
        '#E6007A', '#8247E5', '#0088CC', '#FF060A', '#2775CA',
        '#26A17B'
    ];
    return colors[Math.abs(hash) % colors.length];
}

/** One to three characters for a fallback tile. */
function getMonogram(code) {
    const upper = String(code || '').toUpperCase();
    return upper.length <= 3 ? upper : upper.slice(0, 3);
}

// Legacy names kept as aliases so a page that has not been updated yet still gets a working URL
// rather than `undefined`. They return paths now, not data URLs; every current caller uses
// `getCryptoIconUrl` / `getNetworkIconUrl` directly.
const getCryptoIcon = getCryptoIconUrl;
const getNetworkIcon = getNetworkIconUrl;
const getCryptoIconDataUrl = getCryptoIconUrl;
const getNetworkIconDataUrl = getNetworkIconUrl;

const catalogue = {
    CURRENCY_META,
    COIN_FILES,
    NETWORK_FILES,
    getCryptoIcon,
    getNetworkIcon,
    getCryptoIconUrl,
    getNetworkIconUrl,
    getCryptoIconDataUrl,
    getNetworkIconDataUrl,
    getCurrencyMeta,
    getDeterministicColor,
    getMonogram
};

if (typeof module !== 'undefined' && module.exports) {
    module.exports = catalogue;
}

if (typeof window !== 'undefined') {
    window.CryptoIcons = catalogue;
}
