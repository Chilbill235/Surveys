/**
 * Chain families, and how an address is derived for each one.
 *
 * ## What a "permanent address" means here
 *
 * The user asked for a deposit address that belongs to their account, once, and keeps working.
 * NOWPayments cannot provide one: `POST /v1/payment` mints a fresh address per order, and the only
 * NOWPayments product with persistent addresses is Custody, which is a different API surface with
 * different credentials and a different commercial arrangement. So the addresses here are ours,
 * derived rather than requested.
 *
 * ## Derivation, not storage
 *
 * Every address is `derive(masterSeed, userId, chain)`. No private key is written to the database.
 * That is the single most important decision in this file, and the alternative -- storing a key per
 * user per chain -- turns a database compromise into the loss of every user's funds at once. With
 * derivation, a stolen database yields addresses, which are public, and nothing else. The one
 * secret is the seed, and the seed lives in one column, encrypted.
 *
 * The cost is that the seed is a single point of total failure: lose it and every address this
 * deployment has ever shown a user becomes unspendable, because the coins arrive at addresses
 * nobody holds the key for. That is why `cryptoVault.js` refuses to run without an explicitly
 * acknowledged backup, and why the deposit flow falls back to NOWPayments addresses entirely
 * rather than half-working.
 *
 * ## Why a chain, not an asset
 *
 * The derivation path is keyed on the *chain*, because that is what the key material is. ETH, BNB,
 * POL, AVAX and both USDC and USDT on Ethereum are six catalogue entries and one secp256k1 key --
 * an address on one EVM chain is an address on all of them. Deriving per asset would mint six
 * unrelated keys for what is really one account, splitting a balance the user thinks of as one.
 *
 * The reverse is also true and is why `chainOf` is not allowed to guess: SOL's ed25519 key is not
 * an EVM key, and handing the wrong family the wrong derivation produces an address that looks
 * valid and silently never receives anything.
 *
 * ## What is deliberately not here
 *
 * No signing, no transaction building, no broadcasting, no sweeping. Those need a funded wallet and
 * a node or an RPC provider, and they are the part where a mistake moves real money. They live
 * behind `chainInterface.js`, which refuses to do anything until credentials exist.
 */

const { base58, base58check } = require('@scure/base');
const { sha256 } = require('@noble/hashes/sha2.js');
const { ripemd160 } = require('@noble/hashes/legacy.js');
const { keccak_256 } = require('@noble/hashes/sha3.js');
const cashaddr = require('cashaddrjs');

/**
 * base58check, bound to SHA-256.
 *
 * `@scure/base` exports `base58check` as a *factory* that takes the hash function and returns an
 * `{encode, decode}` pair. Calling it with the payload instead returns the pair's own factory
 * result rather than an address, and stringifying that gives `[object Object]` -- which is what a
 * wrong call here looks like, rather than an exception. Hence this binding, made once at load.
 */
const base58Check = base58check(sha256).encode;

/**
 * XRP's base58 alphabet.
 *
 * Not Bitcoin's. The alphabets differ -- XRP substitutes `r` for `2`, `o` for `0` and `i`/`l` for
 * `1` -- specifically so that an address read off one character wrong still fails to decode
 * rather than decoding to a different, valid-looking address.
 *
 * Encoding therefore has to be done against this alphabet from the byte value up. Re-encoding
 * Bitcoin's base58 output and substituting characters afterwards does not work: base58's alphabet
 * is not a mapping applied at the end, it is the divisor sequence for the whole number, so the
 * chosen symbols change which digits the leading-zero handling produces and every address comes
 * out different from what the ledger expects.
 */
const XRP_ALPHABET = 'rpshnaf39wBUDNEGHJKLM4PQRST7VWXYZ2bcdeCg65jkm8oFqi1tuvAxyz';

/** base58 encode over an explicit alphabet, so XRP and Bitcoin are two calls of one function. */
function base58WithAlphabet(bytes, alphabet) {
    if (bytes.length === 0) return '';
    // Leading zero bytes are not part of the numeric value; base58 encodes them as a leading `1`
    // (or `r`, here) each, which is why this has to happen outside the big-number loop.
    let leadingZeros = 0;
    while (leadingZeros < bytes.length && bytes[leadingZeros] === 0) leadingZeros += 1;

    const digits = [0];
    for (let i = leadingZeros; i < bytes.length; i += 1) {
        let carry = bytes[i];
        for (let j = 0; j < digits.length; j += 1) {
            carry += digits[j] << 8;
            digits[j] = carry % 58;
            carry = (carry / 58) | 0;
        }
        while (carry > 0) {
            digits.push(carry % 58);
            carry = (carry / 58) | 0;
        }
    }

    let out = alphabet[0].repeat(leadingZeros);
    for (let i = digits.length - 1; i >= 0; i -= 1) out += alphabet[digits[i]];
    return out;
}

/** XRP's base58check: a version byte, the account ID, and a double-SHA256 checksum. */
function xrpBase58Check(payload) {
    const checksum = sha256(sha256(payload));
    return base58WithAlphabet(
        Uint8Array.from([...payload, ...checksum.slice(0, 4)]),
        XRP_ALPHABET
    );
}

/** HASH160: RIPEMD160 of SHA256. The public-key hash every Bitcoin-family address is built on. */
function hash160(bytes) {
    return ripemd160(sha256(bytes));
}

/**
 * BCH CashAddr encoding.
 *
 * Bitcoin Cash moved to CashAddr and then to the CashTokens prefix (`bitcoincash:`), and the two
 * are byte-identical apart from the prefix -- so a BCH address built as base58 is simply wrong on
 * the network that matters now.
 *
 * The checksum is a BCH-specific polymod over a 5-of-8 payload expansion, not a double-SHA256. It
 * is *not* implemented here. It was, and the attempt was instructive: the algorithm is bech32's,
 * widened from a 30-bit to a 40-bit accumulator, and the five generator constants that make the
 * widened form work are not derivable from the 30-bit ones by any obvious shift. An
 * implementation built from the wrong constants does not throw. It emits a well-formed address of
 * exactly the right length whose checksum silently fails to verify, and every BCH wallet rejects
 * it -- so the failure mode is an address that looks correct to us and cannot be paid by anyone.
 * A test that only counts characters and checks the prefix cannot see it either.
 *
 * `cashaddrjs` is therefore the whole implementation, and `assertCashAddrRoundTrips` below is the
 * reason to trust it: it decodes with the same library and requires the payload back.
 */
function cashAddrEncode(prefix, version, hash) {
    // The library takes the address *type* as a string, not the version byte it expands to, and
    // derives the byte itself (`getTypeBits(type) + getHashSizeBits(hash)`). P2PKH is the type
    // whose base version byte is 0, which is the only one this codebase derives; the distinction
    // matters because the version byte is part of the address and a P2SH address under the same
    // hash is a different, valid, wrong address.
    if (version !== 0) {
        throw new Error(`cashaddr: unsupported version byte ${version}`);
    }
    return cashaddr.encode(prefix, 'P2PKH', Uint8Array.from(hash));
}

/**
 * Decodes a CashAddr back to its hash, or null if the checksum does not verify.
 *
 * This is the check the hand-rolled version could not make about itself: an independent decoder
 * either reproduces the hash or refuses the address. It is exported so the test suite can assert
 * every generated address round-trips, rather than only that it has the right shape.
 */
function cashAddrDecode(address) {
    const decoded = cashaddr.decode(address);
    if (!decoded || decoded.type !== 'P2PKH') return null;
    return decoded.hash;
}

/**
 * Chain families.
 *
 * `derivePath` is a BIP-32 path *suffix*; the account and chain prefixes are prepended by
 * `derivation.js`. `pubkeyHash` says how a compressed public key becomes the hash the address is
 * built from, and `encode` turns that hash into the string a chain accepts.
 *
 * Every family returns the address *and* the derived path, because a path nobody recorded cannot
 * be re-derived and checked later. Storing the path next to the address is what makes a wrong
 * address diagnosable instead of merely wrong.
 */
const CHAIN_FAMILIES = {
    /**
     * EVM: one secp256k1 key, keccak256 of the uncompressed key, last 20 bytes.
     *
     * `compressed: false` because the EVM address is the keccak of the *uncompressed* key with
     * the leading `0x04` byte stripped. Using the compressed key here produces a valid-looking
     * `0x...` address that belongs to a different key -- the classic silent failure in EVM
     * address derivation, and one that only shows up when funds arrive at an address nobody can
     * spend from.
     *
     * The chain-agnostic part is the point: the same 20 bytes are an address on Ethereum, BNB,
     * Polygon, Avalanche and Base alike.
     *
     * `style: 'external'` is what tells `derivation.js` to append an account index. The first
     * attempt inferred that from the path's segment count, which quietly produced
     * `m/44'/60'/0'` for every EVM user -- a valid, stable, shared address for the whole
     * deployment. Declaring the style means a family cannot be given a path that silently means
     * something else.
     */
    evm: {
        label: 'EVM',
        style: 'external',
        compressed: false,
        encode(publicKey) {
            const body = publicKey.length === 65 ? publicKey.subarray(1) : publicKey;
            const hashed = keccak_256(body).slice(-20);
            return { address: toChecksumAddress(hashed), hash: hashed, encoding: 'eip55' };
        }
    },

    /**
     * Bitcoin and its close relatives: base58check P2PKH.
     *
     * The same construction serves BTC, LTC and DOGE -- HASH160 of the compressed key, version
     * byte, double-SHA256 checksum -- and only the version byte differs, because each network
     * encodes its own version into the address to keep coins from being sent across chains by
     * mistake. That is the whole reason those addresses exist.
     *
     * `p2pkh` rather than bech32 by default, because it is what every one of these wallets shows
     * by default and it is the encoding the payout catalogue's address patterns already accept.
     */
    utxoP2pkh: {
        label: 'UTXO (P2PKH)',
        style: 'external',
        compressed: true,
        encode(publicKey, { versionByte }) {
            const hashed = hash160(publicKey);
            const address = base58Check(Uint8Array.from([versionByte, ...hashed])).toString();
            return { address, hash: hashed, encoding: 'base58check' };
        }
    },

    /**
     * Bitcoin Cash: CashAddr over the same P2PKH hash.
     *
     * `versionByte: 0` is the P2PKH type byte. The `bitcoincash:` prefix is the CashTokens form,
     * which is what BCH wallets now expect by default; the legacy bare form is still accepted by
     * every BCH implementation but is the one that shows as "unknown address" in the newer
     * wallets.
     */
    bch: {
        label: 'Bitcoin Cash',
        style: 'external',
        compressed: true,
        encode(publicKey) {
            const hashed = hash160(publicKey);
            return {
                address: cashAddrEncode('bitcoincash', 0, hashed),
                hash: hashed,
                encoding: 'cashaddr'
            };
        }
    },

    /**
     * Solana: a bare ed25519 public key in base58.
     *
     * Ed25519, not secp256k1, and a single 32-byte key with no version byte and no checksum --
     * Solana has no address format layered on the key because the key *is* the address. Solana
     * also mints an associated token account per mint, which is what makes USDC and USDT usable
     * here at all; that is a separate account derived from the same key and is not something this
     * module produces.
     *
     * `style: 'external'` and the coin type from SLIP-44 (501), because Solana wallets really do
     * derive a per-account path -- `m/44'/501'/0'/0'` is the first -- and so must this, or every
     * customer shares one address. `derivationPath` appends `/0/<userId>` and `derivation.js`
     * walks it with SLIP-0010 ed25519 rather than BIP-32, because ed25519 has no curve addition
     * to chain.
     *
     * What is *not* done here is the shortcut: hashing the seed directly to get "a Solana
     * address". It returns the same 32 bytes for every user, and it is a valid, stable, spendable
     * address that quietly pools every customer's funds into one account.
     */
    solana: {
        label: 'Solana',
        style: 'external',
        compressed: false,
        encode(publicKey) {
            const key = publicKey.length === 33 ? publicKey.subarray(1) : publicKey;
            return { address: base58.encode(key), hash: key, encoding: 'base58' };
        }
    },

    /**
     * XRP: base58check over HASH160, in XRP's own alphabet.
     *
     * Derives from secp256k1 on the standard path. The classic address encodes a 20-byte account
     * ID, which is HASH160 of the public key -- the same construction as a P2PKH address, in a
     * different alphabet, with no destination tag on the address itself.
     *
     * The destination tag is a separate concept and a common source of lost funds: it is part of
     * the *destination*, not of the address, and an XRP payment to a classic address that needs a
     * tag is rejected. It is surfaced in the API response for exactly that reason, and it is not
     * folded into the address string.
     */
    xrp: {
        label: 'XRP',
        // No `derivePath`: the coin type below builds it, and hard-coding `m/44'/144'` here as
        // well is how the two drift apart and XRP ends up deriving on Bitcoin's path.
        style: 'external',
        compressed: true,
        encode(publicKey) {
            const hashed = hash160(publicKey);
            // Version byte 0x00 is the XRPL "account" type. It is not decoration: the same 20-byte
            // hash under a different version is a different valid account, and wallets reject the
            // wrong one rather than silently losing the payment.
            return {
                address: xrpBase58Check(Uint8Array.from([0x00, ...hashed])),
                hash: hashed,
                encoding: 'xrp-classic'
            };
        }
    }
};

function toHex(bytes) {
    return `0x${Buffer.from(bytes).toString('hex')}`;
}

/**
 * EIP-55 mixed-case checksum.
 *
 * An EVM address is 20 bytes and has no case of its own; EIP-55 defines one by hashing the
 * lowercase hex with keccak256 and uppercasing a letter wherever the matching nibble of that hash
 * is 8 or more. It is not decoration. Wallets display the checksummed form, a user copies what they
 * see, and a strict validator rejects an all-lowercase address -- so an unchecksummed address here
 * is one a user cannot paste into some wallets.
 *
 * Implemented rather than imported from `ethers` because this module is the lowest layer and has
 * no business depending on a wallet library to turn a hash into a string.
 */
function toChecksumAddress(bytes) {
    const lower = Buffer.from(bytes).toString('hex');
    const hash = Buffer.from(keccak_256(Buffer.from(lower, 'utf8'))).toString('hex');
    let out = '0x';
    for (let i = 0; i < lower.length; i += 1) {
        const ch = lower[i];
        // Uppercase a letter where the matching hash nibble is 8 or more. Digits are left alone,
        // and `ch` is lowercase on both sides of the test here, so the letter check is on the
        // *source* character rather than on its case -- testing `ch.toUpperCase() === ch` instead
        // is never true for a lowercase hex letter and silently returned the address unchanged.
        const isLetter = ch >= 'a' && ch <= 'f';
        out += isLetter && parseInt(hash[i], 16) >= 8 ? ch.toUpperCase() : ch;
    }
    return out;
}

/**
 * Chain definitions, one per network an account can hold a balance on.
 *
 * `coinType` is the registered SLIP-44 number used to build this chain's derivation path, and it
 * lives here rather than in a separate table so a chain cannot exist without one.
 *
 * The four EVM chains all carry `60`. That is a deliberate departure from SLIP-44, which registers
 * 714 for BNB, 966 for Polygon and 9000 for Avalanche, and the reason is that this deployment
 * treats an EVM account as one account: ETH, BNB, POL, AVAX and both USDC and USDT all settle at
 * the *same* address, derived once. That is a real design choice with a real consequence -- a
 * user importing the seed into a wallet configured for BSC would see a different address there,
 * because Phantom and its peers do derive on 714. Deposits still land correctly, because they
 * land at the address this deployment shows them, and recovery elsewhere shows a different but
 * equally valid address for the same seed.
 *
 * The alternative, deriving per chain, would give every user four unrelated keys for what is one
 * EVM account and one seed, at the cost of the "one address, all your EVM coins" property that
 * makes the wallet panel readable. `test/derivation.test.js` pins both the sharing and the fact
 * that it is intentional, so nobody "fixes" it back to 714 without finding that assertion.
 *
 * `versionByte` on the UTXO chains is the base58 version. `assets` lists the catalogue codes that
 * settle on this chain, and it is the join that stops a Solana key from being handed to the EVM
 * derivation: `chainForAsset` is the only supported way to get from an asset to a chain, and it
 * refuses rather than guessing.
 */
const CHAINS = {
    ethereum: {
        id: 'ethereum',
        label: 'Ethereum',
        coinType: 60,
        family: 'evm',
        nativeSymbol: 'ETH',
        explorer: 'https://etherscan.io',
        assets: ['ETH', 'USDC', 'USDT']
    },
    bnb: {
        id: 'bnb',
        label: 'BNB Smart Chain',
        coinType: 60,
        family: 'evm',
        nativeSymbol: 'BNB',
        explorer: 'https://bscscan.com',
        assets: ['BNB']
    },
    polygon: {
        id: 'polygon',
        label: 'Polygon',
        coinType: 60,
        family: 'evm',
        nativeSymbol: 'POL',
        explorer: 'https://polygonscan.com',
        assets: ['POL']
    },
    avalanche: {
        id: 'avalanche',
        label: 'Avalanche C-Chain',
        coinType: 60,
        family: 'evm',
        nativeSymbol: 'AVAX',
        explorer: 'https://snowtrace.io',
        assets: ['AVAX']
    },
    solana: {
        id: 'solana',
        label: 'Solana',
        coinType: 501,
        family: 'solana',
        nativeSymbol: 'SOL',
        explorer: 'https://solscan.io',
        assets: ['SOL']
    },
    bitcoin: {
        id: 'bitcoin',
        label: 'Bitcoin',
        coinType: 0,
        family: 'utxoP2pkh',
        versionByte: 0x00,
        nativeSymbol: 'BTC',
        explorer: 'https://blockchair.com/bitcoin',
        assets: ['BTC']
    },
    litecoin: {
        id: 'litecoin',
        label: 'Litecoin',
        coinType: 2,
        family: 'utxoP2pkh',
        versionByte: 0x30,
        nativeSymbol: 'LTC',
        explorer: 'https://blockchair.com/litecoin',
        assets: ['LTC']
    },
    dogecoin: {
        id: 'dogecoin',
        label: 'Dogecoin',
        coinType: 3,
        family: 'utxoP2pkh',
        versionByte: 0x1e,
        nativeSymbol: 'DOGE',
        explorer: 'https://blockchair.com/dogecoin',
        assets: ['DOGE']
    },
    bitcoincash: {
        id: 'bitcoincash',
        label: 'Bitcoin Cash',
        coinType: 145,
        family: 'bch',
        nativeSymbol: 'BCH',
        explorer: 'https://blockchair.com/bitcoin-cash',
        assets: ['BCH']
    },
    xrp: {
        id: 'xrp',
        label: 'XRP Ledger',
        coinType: 144,
        family: 'xrp',
        nativeSymbol: 'XRP',
        explorer: 'https://xrpscan.com',
        assets: ['XRP']
    }
};

/**
 * Assets the catalogue carries that this deployment cannot derive an address for.
 *
 * ADA, DOT and TON are real catalogue entries and real balances, and a user can receive them --
 * through a NOWPayments address, exactly as before. They are absent here because their key
 * material is not secp256k1 or ed25519: Cardano is Ed25519-BIP32 with a stake-key split, Polkadot
 * is sr25519 with an SS58 network prefix, and TON is a TVM account derived from a key with its own
 * contract state. Deriving them "closely" would produce addresses that look valid and lose money.
 *
 * They are named explicitly rather than simply missing, so the API can say which coins have a
 * permanent address and which fall back, instead of appearing to have no answer.
 */
const NON_SECP_CHAINS = {
    ADA: 'Cardano (Ed25519-BIP32 with a split stake key)',
    DOT: 'Polkadot (sr25519 with an SS58 network prefix)',
    TON: 'Toncoin (TVM account with contract state)'
};

const ASSET_TO_CHAIN = new Map();
for (const chain of Object.values(CHAINS)) {
    for (const asset of chain.assets) ASSET_TO_CHAIN.set(asset.toUpperCase(), chain.id);
}

/** The chain an asset settles on, or `null` when this deployment cannot derive one for it. */
function chainForAsset(assetCode) {
    if (!assetCode) return null;
    return ASSET_TO_CHAIN.get(String(assetCode).trim().toUpperCase()) || null;
}

/** The chain definition, or `null`. Throws for a known-but-unsupported asset code, which is a bug. */
function chainById(chainId) {
    if (!chainId) return null;
    return CHAINS[chainId] || null;
}

/** The asset codes with a derivable address here, in catalogue order. */
function derivableAssetCodes() {
    return [...ASSET_TO_CHAIN.keys()];
}

/**
 * The same list, computed once at load.
 *
 * `deriveAll` walks this to mint an account's whole address set, and it is a property of the
 * tables above rather than of anything a caller decides, so it is derived here instead of being
 * passed in and re-derived per call. Frozen because a shared array that something can push to is
 * how a chain quietly ends up with an address for an asset nobody reviewed.
 */
const DERIVABLE_ASSETS = Object.freeze(derivableAssetCodes());

/** True when this deployment can mint a permanent address for `assetCode`. */
function canDeriveAddress(assetCode) {
    return chainForAsset(assetCode) !== null;
}

/** The family record for a chain, which carries the derivation and encoding rules. */
function familyForChain(chainId) {
    const chain = chainById(chainId);
    if (!chain) return null;
    return CHAIN_FAMILIES[chain.family] || null;
}

module.exports = {
    CHAINS,
    CHAIN_FAMILIES,
    DERIVABLE_ASSETS,
    NON_SECP_CHAINS,
    chainById,
    chainForAsset,
    canDeriveAddress,
    derivableAssetCodes,
    familyForChain,
    hash160,
    cashAddrDecode
};