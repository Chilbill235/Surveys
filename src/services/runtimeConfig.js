'use strict';

/**
 * Public runtime configuration registry.
 *
 * One place answers "what is the platform allowed to do right now" for the browser:
 * game display names, categories and economic limits, supported assets and their
 * networks, the house edge, live-bets thresholds, and feature flags. Values that are
 * deployment-dependent come from environment variables with safe defaults, so a
 * missing variable changes a setting instead of breaking a page.
 *
 * The result is cached for 30 seconds and carries an ETag computed from the response
 * body, so repeated conditional requests are answered with 304.
 */

const crypto = require('crypto');
const limits = require('./casinoLimits');
const { DEPOSIT_ASSETS } = require('./depositAssets');
const chains = require('./chains');

const HOUSE_EDGE_BPS = 100;
const RTP_BPS = 10000 - HOUSE_EDGE_BPS;

// The 18 Originals, in catalogue order. `displayName` is the only name a client
// should render; raw slugs never belong in user-facing text.
const GAMES = [
    { slug: 'cross_road', displayName: 'Cross the Road', category: 'arcade', volatility: 'medium', supportsMultiStep: true },
    { slug: 'dice', displayName: 'Dice', category: 'instant', volatility: 'low', supportsMultiStep: false },
    { slug: 'plinko', displayName: 'Plinko', category: 'instant', volatility: 'high', supportsMultiStep: false },
    { slug: 'roulette', displayName: 'Roulette', category: 'table', volatility: 'medium', supportsMultiStep: false },
    { slug: 'crash', displayName: 'Crash', category: 'multiplier', volatility: 'high', supportsMultiStep: false },
    { slug: 'wheel', displayName: 'Wheel', category: 'multiplier', volatility: 'high', supportsMultiStep: false },
    { slug: 'blackjack', displayName: 'Blackjack', category: 'table', volatility: 'low', supportsMultiStep: true },
    { slug: 'coinflip', displayName: 'CoinFlip', category: 'instant', volatility: 'low', supportsMultiStep: true },
    { slug: 'slots', displayName: 'Slots', category: 'arcade', volatility: 'high', supportsMultiStep: false },
    { slug: 'slots_outlaw', displayName: 'Outlaw Hoodies', category: 'arcade', volatility: 'high', supportsMultiStep: false },
    { slug: 'slots_candy', displayName: 'Candyhood', category: 'arcade', volatility: 'high', supportsMultiStep: false },
    { slug: 'baccarat', displayName: 'Baccarat', category: 'table', volatility: 'low', supportsMultiStep: false },
    { slug: 'limbo', displayName: 'Limbo', category: 'multiplier', volatility: 'extreme', supportsMultiStep: false },
    { slug: 'keno', displayName: 'Keno', category: 'instant', volatility: 'high', supportsMultiStep: false },
    { slug: 'dragon_tiger', displayName: 'Dragon Tiger', category: 'table', volatility: 'low', supportsMultiStep: false },
    { slug: 'sic_bo', displayName: 'Sic Bo', category: 'table', volatility: 'medium', supportsMultiStep: false },
    { slug: 'rps', displayName: 'Rock Paper Scissors', category: 'instant', volatility: 'low', supportsMultiStep: false },
    { slug: 'auto_roulette', displayName: 'Auto Roulette', category: 'table', volatility: 'medium', supportsMultiStep: false }
];

const ASSET_DECIMALS = {
    BTC: 8, ETH: 18, LTC: 8, BCH: 8, SOL: 9, DOGE: 8, XRP: 6,
    ADA: 6, AVAX: 18, BNB: 18, DOT: 10, POL: 18, TON: 9, TRX: 6, USDC: 6, USDT: 6
};

function envFlag(name, fallback = true) {
    const raw = process.env[name];
    if (raw === undefined || raw === '') return fallback;
    return !['0', 'false', 'off', 'no'].includes(String(raw).trim().toLowerCase());
}

function envInt(name, fallback) {
    const value = Number(process.env[name]);
    return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : fallback;
}

function addressFormatFor(chain) {
    if (!chain) return 'none';
    if (chain.family === 'evm') return 'evm_hex';
    if (chain.family === 'solana') return 'base58';
    if (chain.id === 'bitcoin') return 'legacy_btc';
    if (chain.id === 'litecoin') return 'ltc';
    if (chain.id === 'dogecoin') return 'doge';
    if (chain.family === 'bch') return 'legacy_btc';
    if (chain.family === 'xrp') return 'base58';
    return 'none';
}

function walletConnectTypeFor(chain) {
    if (!chain) return 'none';
    if (chain.family === 'evm') return 'evm';
    if (chain.family === 'solana') return 'solana';
    return 'none';
}

function assetConfig() {
    const minDepositUsdCents = envInt('MIN_DEPOSIT_USD_CENTS', 100);
    const minWithdrawUsdCents = envInt('MIN_WITHDRAW_USD_CENTS', 100);
    const requiredConfirmations = envInt('REQUIRED_CONFIRMATIONS', 2);
    return DEPOSIT_ASSETS.map((asset) => {
        const chainId = chains.chainForAsset(asset.code);
        const chain = chainId ? chains.chainById(chainId) : null;
        const label = chain ? chain.label : asset.network.label;
        const explorerBase = chain ? chain.explorer : '';
        return {
            symbol: asset.code,
            name: asset.label,
            decimals: ASSET_DECIMALS[asset.code] || 8,
            displayPrecision: ASSET_DECIMALS[asset.code] > 8 ? 6 : 8,
            networks: [{
                id: asset.network.value,
                label,
                chainId,
                addressFormat: addressFormatFor(chain),
                requiresMemo: asset.code === 'XRP' || asset.code === 'TON',
                walletConnectType: walletConnectTypeFor(chain),
                explorerTxUrlTemplate: explorerBase ? `${explorerBase}/tx/{txHash}` : '',
                minDepositMinor: '0',
                minDepositUsdCents,
                minWithdrawMinor: '0',
                minWithdrawUsdCents,
                withdrawFlatFeeMinor: '0',
                requiredConfirmations,
                estimatedArrivalText: 'Usually within minutes after confirmation',
                depositsEnabled: true,
                withdrawalsEnabled: Boolean(asset.withdrawalAssetCode)
            }]
        };
    });
}

function fxConfig(loadedAtMs) {
    let rates = { USD: 1 };
    try {
        const parsed = JSON.parse(process.env.FX_RATES_JSON || '');
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            rates = { USD: 1, ...parsed };
        }
    } catch {
        // No override supplied: the USD base map is the deterministic fallback.
    }
    return {
        baseCurrency: 'USD',
        fxRates: rates,
        updatedAtMs: loadedAtMs,
        maxFxAgeSec: envInt('MAX_FX_AGE_SEC', 300)
    };
}

function buildConfig(loadedAtMs = Date.now()) {
    const economics = {
        houseEdgeBps: HOUSE_EDGE_BPS,
        rtpBps: RTP_BPS,
        minBetUsdCents: Math.round(limits.MIN_BET * 100),
        maxBetUsdCents: Math.round(limits.MAX_BET * 100),
        maxPayoutUsdCents: Math.round(limits.MAX_WIN * 100),
        betStepUsdCents: 10,
        quickChipsUsd: [0.1, 0.5, 1, 5, 10, 25, 50, 100],
        maxAutoRounds: envInt('MAX_AUTO_ROUNDS', 1000),
        maxMultiStepDurationSec: envInt('MAX_MULTI_STEP_DURATION_SEC', 900),
        multiplierPrecisionDigits: 2
    };
    return {
        version: 1,
        generatedAtMs: loadedAtMs,
        platform: {
            siteName: process.env.SITE_NAME || 'Hoodbits',
            logoMark: 'HB',
            tagline: 'Provably fair crypto casino',
            supportEmail: process.env.SUPPORT_EMAIL || 'support@hoodbits.com',
            supportWidgetEnabled: envFlag('ENABLE_CHAT_WIDGET', true),
            maintenanceMode: envFlag('ENABLE_MAINTENANCE_BANNER', false),
            maintenanceBannerText: process.env.MAINTENANCE_BANNER_TEXT || ''
        },
        games: GAMES.map((game) => ({
            ...game,
            houseEdgeBps: HOUSE_EDGE_BPS,
            rtpBps: RTP_BPS,
            minBetUsdCents: economics.minBetUsdCents,
            maxBetUsdCents: economics.maxBetUsdCents,
            maxPayoutUsdCents: economics.maxPayoutUsdCents,
            betStepUsdCents: economics.betStepUsdCents,
            quickChipsUsd: economics.quickChipsUsd,
            maxAutoRounds: economics.maxAutoRounds,
            supportsTurbo: envFlag('ENABLE_TURBO', true),
            enabled: true
        })),
        economics,
        assets: assetConfig(),
        fx: fxConfig(loadedAtMs),
        limits: {
            rateLimits: {
                auth: '10/min',
                withdraw: '10/min',
                tip: '20/min',
                redeem: '10/min',
                bet: '120/min'
            },
            idempotencyTtlSec: envInt('IDEMPOTENCY_TTL_SEC', 86400),
            liveBetsRingBufferSize: 50,
            highWinMinUsdCents: envInt('HIGH_WIN_MIN_USD_CENTS', 1000),
            luckyWinMinMultiplierBps: envInt('LUCKY_WIN_MIN_MULTIPLIER_BPS', 10000),
            tipMinUsdCents: envInt('TIP_MIN_USD_CENTS', 100),
            tipMaxUsdCents: envInt('TIP_MAX_USD_CENTS', 100000000),
            tipDailyCapUsdCents: envInt('TIP_DAILY_CAP_USD_CENTS', 100000000)
        },
        features: {
            ENABLE_AUTOBET: envFlag('ENABLE_AUTOBET', true),
            ENABLE_TIPS: envFlag('ENABLE_TIPS', true),
            ENABLE_REDEEM: envFlag('ENABLE_REDEEM', true),
            ENABLE_WALLET_CONNECT: envFlag('ENABLE_WALLET_CONNECT', true),
            ENABLE_TURBO: envFlag('ENABLE_TURBO', true),
            ENABLE_CHAT_WIDGET: envFlag('ENABLE_CHAT_WIDGET', true),
            ENABLE_SOUND: envFlag('ENABLE_SOUND', true),
            ENABLE_STEALTH_MODE: envFlag('ENABLE_STEALTH_MODE', true),
            ENABLE_2FA: envFlag('ENABLE_2FA', true),
            ENABLE_GEO_GUARD: envFlag('ENABLE_GEO_GUARD', true)
        },
        transport: {
            wsHeartbeatMs: envInt('WS_HEARTBEAT_MS', 15000),
            wsReconnectMinMs: envInt('WS_RECONNECT_MIN_MS', 500),
            wsReconnectMaxMs: envInt('WS_RECONNECT_MAX_MS', 10000),
            wsReconnectJitter: 0.25,
            httpTimeoutMs: envInt('HTTP_TIMEOUT_MS', 10000)
        }
    };
}

let cached = null;
let cachedAt = 0;
const CACHE_TTL_MS = 30_000;

/** Returns the serialized public config and its quoted ETag. */
function getPublicConfig() {
    const now = Date.now();
    if (!cached || now - cachedAt > CACHE_TTL_MS) {
        const config = buildConfig(now);
        const body = JSON.stringify(config);
        const hash = crypto.createHash('sha256').update(body).digest('hex').slice(0, 32);
        cached = { body, etag: `"${hash}"`, config };
        cachedAt = now;
    }
    return cached;
}

module.exports = {
    GAMES,
    HOUSE_EDGE_BPS,
    RTP_BPS,
    buildConfig,
    getPublicConfig,
    envFlag
};
