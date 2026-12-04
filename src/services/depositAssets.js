/**
 * The coins this deployment can receive, and what to call them.
 *
 * ## Why this is one list and not two
 *
 * There were three independent lists and they disagreed, which is the entire bug this file
 * removes:
 *
 *   - `cryptoDestinations` (`payoutOptions.js`) -- nine assets the app knows how to **send**. Used
 *     to be the balance endpoint's coin list, which is why the wallet offered a coin the deposit
 *     form would refuse and why a coin the deposit form offered could be missing from the wallet
 *     that shows its balance.
 *   - `REVIEWED_DEPOSIT_CURRENCIES` (`paymentController.js`) -- sixteen tickers the app has
 *     reviewed and will accept. A `Set` of bare strings, so it carried no name and no symbol, and
 *     the browser kept a fourth list of its own just to label them.
 *   - `cryptoCurrencyNames` (`public/app.js`) -- the same sixteen names, in the client, where
 *     nothing could keep them in step with the server's list.
 *
 * One catalogue, imported by the server, is the only arrangement that survives the next coin
 * being added.
 *
 * ## The list itself
 *
 * `providerCode` is what NOWPayments calls the currency. It is usually the same string, but not
 * always, and the mismatches are why "we support it" and "it appears in the picker" were two
 * different statements:
 *
 *   - `matic` is the network; the asset is POL and the provider now lists `pol` as well as
 *     `matic`. `providerCode` is an array because a provider may accept either spelling.
 *   - `trx` is TRON's chain, and the tokens on it are separate provider currencies entirely
 *     (`usdttrc20`), so TRX itself is a currency like any other.
 *
 * `withdrawalAssetCode` is the payout catalogue entry this coin sends from, where there is one.
 * It is `null` for coins the app cannot send -- which is most of them. A deposit-only coin is
 * still a coin: someone can hold one, and it belongs in their balance. It simply cannot be the
 * destination of a withdrawal, and `findDestination` says so rather than this file pretending
 * the distinction does not exist.
 */

const DEPOSIT_ASSETS = [
    { code: 'BTC', label: 'Bitcoin', symbol: 'BTC', providerCode: ['btc'], withdrawalAssetCode: 'BTC', network: { value: 'bitcoin', label: 'Bitcoin' } },
    { code: 'ETH', label: 'Ethereum', symbol: 'ETH', providerCode: ['eth'], withdrawalAssetCode: 'ETH', network: { value: 'ethereum', label: 'Ethereum (ERC-20)' } },
    { code: 'LTC', label: 'Litecoin', symbol: 'LTC', providerCode: ['ltc'], withdrawalAssetCode: 'LTC', network: { value: 'litecoin', label: 'Litecoin' } },
    { code: 'BCH', label: 'Bitcoin Cash', symbol: 'BCH', providerCode: ['bch'], withdrawalAssetCode: 'BCH', network: { value: 'bitcoin-cash', label: 'Bitcoin Cash' } },
    { code: 'SOL', label: 'Solana', symbol: 'SOL', providerCode: ['sol'], withdrawalAssetCode: 'SOL', network: { value: 'solana', label: 'Solana' } },
    { code: 'DOGE', label: 'Dogecoin', symbol: 'DOGE', providerCode: ['doge'], withdrawalAssetCode: 'DOGE', network: { value: 'dogecoin', label: 'Dogecoin' } },
    { code: 'XRP', label: 'XRP', symbol: 'XRP', providerCode: ['xrp'], withdrawalAssetCode: 'XRP', network: { value: 'ripple', label: 'XRP Ledger' } },

    // Deposit-only. The app can receive these and cannot send them, so a balance in one of these
    // is a real position with no withdrawal route out of it.
    { code: 'ADA', label: 'Cardano', symbol: 'ADA', providerCode: ['ada'], withdrawalAssetCode: null, network: { value: 'cardano', label: 'Cardano' } },
    { code: 'AVAX', label: 'Avalanche', symbol: 'AVAX', providerCode: ['avax'], withdrawalAssetCode: null, network: { value: 'avalanche', label: 'Avalanche' } },
    { code: 'BNB', label: 'BNB', symbol: 'BNB', providerCode: ['bnb'], withdrawalAssetCode: null, network: { value: 'bsc', label: 'BNB Smart Chain (BEP-20)' } },
    { code: 'DOT', label: 'Polkadot', symbol: 'DOT', providerCode: ['dot'], withdrawalAssetCode: null, network: { value: 'polkadot', label: 'Polkadot' } },
    { code: 'POL', label: 'Polygon', symbol: 'POL', providerCode: ['pol', 'matic'], withdrawalAssetCode: null, network: { value: 'polygon', label: 'Polygon' } },
    { code: 'TON', label: 'Toncoin', symbol: 'TON', providerCode: ['ton'], withdrawalAssetCode: null, network: { value: 'ton', label: 'Toncoin' } },
    { code: 'TRX', label: 'TRON', symbol: 'TRX', providerCode: ['trx'], withdrawalAssetCode: null, network: { value: 'tron', label: 'TRON (TRC-20)' } },
    { code: 'USDC', label: 'USD Coin', symbol: 'USDC', providerCode: ['usdc'], withdrawalAssetCode: 'USDC', network: { value: 'ethereum', label: 'Ethereum (ERC-20)' } },
    { code: 'USDT', label: 'Tether', symbol: 'USDT', providerCode: ['usdt'], withdrawalAssetCode: null, network: { value: 'ethereum', label: 'Ethereum (ERC-20)' } },
];

const BY_PROVIDER_CODE = new Map();
for (const asset of DEPOSIT_ASSETS) {
    for (const code of asset.providerCode) BY_PROVIDER_CODE.set(code.toLowerCase(), asset);
}

const BY_ASSET_CODE = new Map(DEPOSIT_ASSETS.map((asset) => [asset.code.toUpperCase(), asset]));

/** The reviewed provider tickers, derived from the catalogue so the two cannot drift apart. */
function reviewedProviderCodes() {
    return new Set(DEPOSIT_ASSETS.flatMap((asset) => asset.providerCode));
}

/** The catalogue entry for a provider ticker such as `btc`, or `null`. */
function assetForProviderCode(code) {
    if (!code) return null;
    return BY_PROVIDER_CODE.get(String(code).toLowerCase()) || null;
}

/**
 * The catalogue entry for one of our own asset codes, such as `USDC`.
 *
 * Tries the exact code first and then the provider spelling, because a provider that calls
 * Polygon `matic` will write that string into `deposits.pay_currency` while the catalogue calls it
 * `POL`, and the two have to resolve to the same row or a balance splits in half.
 */
function assetForCode(code) {
    if (!code) return null;
    const upper = String(code).toUpperCase();
    if (BY_ASSET_CODE.has(upper)) return BY_ASSET_CODE.get(upper);
    return assetForProviderCode(upper);
}

/**
 * The catalogue entries this deployment can actually receive.
 *
 * `supported` is the provider's own list, lowercased. An empty list means "we could not ask" --
 * an unconfigured or unreachable provider reports nothing -- so the whole catalogue is returned
 * rather than nothing, which is the difference between a deployment with crypto switched off and
 * a deployment where every coin vanished.
 */
function assetsAcceptedBy(supported) {
    const codes = new Set((supported || []).map((code) => String(code).toLowerCase()));
    if (codes.size === 0) return DEPOSIT_ASSETS.slice();
    return DEPOSIT_ASSETS.filter((asset) => asset.providerCode.some((code) => codes.has(code)));
}

module.exports = {
    DEPOSIT_ASSETS,
    assetsAcceptedBy,
    assetForCode,
    assetForProviderCode,
    reviewedProviderCodes,
};
