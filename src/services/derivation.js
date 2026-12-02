/**
 * Turning the master seed into an address.
 *
 * ## The shape of a path
 *
 * `m/84'/0'/0'/0/<index>` for a Bitcoin-family coin, `m/44'/60'/0'/0/<index>` for EVM, and so on.
 * Two things about that are load-bearing rather than conventional:
 *
 * **Purpose, coin type, account.** The coin type is the registered SLIP-44 number for that chain
 * (0 Bitcoin, 2 Litecoin, 3 Dogecoin, 145 BCH, 501 Solana, 60 Ethereum, 144 XRP), not a count of
 * how many chains this deployment supports. Those numbers are a registry, so a path written here
 * means the same thing in any other wallet, and so a key recovered from a backup elsewhere lands
 * on the same addresses.
 *
 * **Change is always 0.** Everything derived here is a receiving address and will never spend, so
 * every path is on the external branch. Deriving on the change branch would be a way to confuse a
 * deposit address with a change address, which is the confusion that loses funds.
 *
 * ## Why the index is the user id
 *
 * `index = userId`, on `account 0`. Two reasons that are not interchangeable:
 *
 * It makes derivation total -- every user has an address on every chain, derivable without a
 * database row existing, so the address shown on a receipt can always be re-derived and checked.
 * And it makes the path stable forever, because a user id never changes.
 *
 * The tempting alternative, a random index stored in a table, buys a property nobody asked for at
 * the cost of the one that matters: a lost row becomes an unrecoverable address. The seed plus the
 * user id is the entire recovery story, and it is worth having in full.
 *
 * ## The index is not the address
 *
 * An address is a *child key*, and the index selects which child. Nobody but this module and the
 * seed knows the private key for `m/84'/0'/0'/0/42` -- the address is derived from it and never
 * stored alongside it, so the database cannot be used to reconstruct a key even if it were stolen.
 */

const { createHmac } = require('node:crypto');
const { HDKey } = require('@scure/bip32');
const { secp256k1 } = require('@noble/curves/secp256k1.js');
const { ed25519 } = require('@noble/curves/ed25519.js');
const {
    CHAINS,
    chainById,
    chainForAsset,
    familyForChain,
    DERIVABLE_ASSETS
} = require('./chains');

/** HMAC-SHA512, which is what SLIP-0010 ed25519 is built from. */
function hmacSha512(key, data) {
    return createHmac('sha512', key).update(data).digest();
}

/**
 /**
 * SLIP-44 coin types, as declared by the chain definitions.
 *
 * Read from the chains rather than kept as a second table here, because the two are the same fact
 * and a second copy is how a chain ends up deriving on another chain's path. The four EVM entries
 * sharing `60` is deliberate and is argued in full on `CHAINS` in `chains.js`.
 *
 * Kept as a named export for the tests that assert the registered values. That is the one place a
 * copy of this fact is useful -- the assertion has to say *which* number each chain should carry,
 * and reading the expected value back out of the same table it came from would make the check
 * vacuous.
 */
const COIN_TYPES = Object.fromEntries(
    Object.values(CHAINS)
        .filter((chain) => chain.coinType !== undefined)
        .map((chain) => [chain.id, chain.coinType])
);

/**
 * The account-level prefix for a chain: `m/44'/<coin type>'/0'`.
 *
 * Every derivable chain here is BIP-44 shaped, including Solana -- see the note in `chains.js` for
 * why ed25519 still takes a five-level path, and `ed25519PublicKeyAt` for how it is walked without
 * BIP-32.
 */
function basePathFor(chainId) {
    const chain = chainById(chainId);
    if (!chain) throw new Error(`Unknown chain ${chainId}`);
    const coinType = chain.coinType;
    if (coinType === undefined) {
        throw new Error(`No SLIP-44 coin type declared for ${chainId}`);
    }
    return `m/44'/${coinType}'/0'`;
}

/**
 * True when a family's path takes an account index after it.
 *
 * Read from `style`, and defaulting to `true` rather than testing for the literal `'external'`.
 * The failure that default prevents is the worst one available here: a family added to the chain
 * table without a `style` would get no index, so *every user on that chain would share a single
 * address*. That address is valid, stable, and deposits real money to a key that every customer's
 * funds are now mixed into. Defaulting the other way makes a new family fail loudly -- a family
 * that genuinely cannot take an index has to say `style: 'fixed'`, which is the one thing only
 * Solana means.
 *
 * The earlier attempt also inferred this from the path's segment count, which returned the
 * account-level prefix for every secp256k1 chain. Same outcome, for the same reason.
 */
function takesAccountIndex(chainId) {
    const family = familyForChain(chainId);
    if (!family) throw new Error(`Unknown chain ${chainId}`);
    return family.style !== 'fixed';
}

/**
 * The full path for a user on a chain.
 *
 * Throws rather than returning a default when the user id is not a positive integer. A path built
 * from `undefined` or `NaN` produces a *valid* address from a different key, and the failure shows
 * up as a user whose deposits go to an address nobody can spend from -- which is not a crash, so
 * nothing would report it.
 */
function derivationPath(chainId, userId) {
    const base = basePathFor(chainId);
    if (!takesAccountIndex(chainId)) return base;

    const id = Number(userId);
    if (!Number.isInteger(id) || id < 1 || id > 0x7fffffff) {
        throw new Error(`User id must be a positive integer to derive an address, got ${userId}`);
    }
    return `${base}/0/${id}`;
}

/**
 * SLIP-0010 ed25519 derivation.
 *
 * Ed25519 has no BIP-32: there is no elliptic-curve addition to chain, so a BIP-32 implementation
 * cannot derive it at all. SLIP-0010 replaces the curve maths with HMAC-SHA512:
 *
 *   I  = HMAC-SHA512(key = "ed25519 seed", data = seed)
 *   IL = the next key on the path, IR = the chain code for the level below
 *
 * and each level is `HMAC-SHA512(key = chainCode, data = 0x00 || key || ser32(index))`.
 *
 * This matters because the shortcut is not available. Deriving "one Solana address per user" by
 * hashing the seed produces *the same address for every user*, which is a valid address, is
 * stable, and mixes every customer's Solana deposits into a single account nobody can attribute.
 * Nothing about that failure looks like an error. Solana wallets do derive per-account paths
 * (`m/44'/501'/0'/0'` for the first), and this is how.
 *
 * The trailing `0x00` separator on the hardened form is required: without it a key and a chain
 * code could be arranged to produce the same HMAC input, which would make two different paths
 * yield the same key.
 */
function ed25519PublicKeyAt(seedBytes, path) {
    const HARDENED = 0x80000000;
    const ser32 = (n) => {
        const out = Buffer.alloc(4);
        out.writeUInt32BE(n, 0);
        return out;
    };

    let key = hmacSha512(Buffer.from('ed25519 seed', 'utf8'), seedBytes);
    let chainCode = key.subarray(32);
    let privateKey = key.subarray(0, 32);

    for (const rawIndex of path.split('/').slice(1)) {
        const hardened = rawIndex.endsWith("'");
        const index = Number(hardened ? rawIndex.slice(0, -1) : rawIndex);
        if (!Number.isInteger(index)) {
            throw new Error(`Malformed ed25519 derivation path: ${path}`);
        }
        // Hardened levels are offset by 2^31, per BIP-32, and additionally zero-padded on the
        // left of the key material.
        const data = Buffer.concat([
            hardened ? Buffer.from([0x00]) : Buffer.alloc(0),
            privateKey,
            ser32((hardened ? HARDENED : 0) + index)
        ]);
        key = hmacSha512(chainCode, data);
        chainCode = key.subarray(32);
        privateKey = key.subarray(0, 32);
    }

    return ed25519.getPublicKey(privateKey);
}

/**
 * The public key at a path, in whichever form the family's encoder wants.
 *
 * secp256k1 returns a compressed key for EVM as well, because the EVM encoder strips the prefix
 * and hashes the body -- it wants the 64-byte body, not the 33-byte wrapper, and asking for the
 * wrong one here is the single easiest way to derive a valid-looking address for the wrong key.
 */
function publicKeyAt(seedBytes, chainId, userId) {
    const family = familyForChain(chainId);
    if (!family) throw new Error(`Unknown chain ${chainId}`);

    if (chainId === 'solana') {
        // SLIP-0010 ed25519, on the same BIP-44-shaped path the wallets use. `style: 'fixed'` on
        // the family is what stops `derivationPath` appending an index twice.
        const path = derivationPath(chainId, userId);
        return { publicKey: ed25519PublicKeyAt(seedBytes, path), family, path };
    }

    const root = HDKey.fromMasterSeed(seedBytes, secp256k1);
    const path = derivationPath(chainId, userId);
    const node = root.derive(path);

    // Compressed for the hash160 chains; uncompressed for EVM, which keccaks the 64-byte body.
    if (family.compressed === false) {
        return { publicKey: node.publicKey.slice(1), family, path };
    }
    return { publicKey: node.publicKey, family, path };
}

/**
 * Derive one user's address on one chain.
 *
 * Returns the address, the path it came from, the hash the address encodes, and the encoding --
 * all four, because each answers a different question later: the address is what the user
 * copies, the path is how the derivation is re-checked, the hash is what a chain watcher matches
 * against, and the encoding tells the frontend which validation rule applies.
 */
function deriveAddress(seedBytes, chainId, userId) {
    const chain = chainById(chainId);
    if (!chain) throw new Error(`Unknown chain ${chainId}`);

    const { publicKey, family, path } = publicKeyAt(seedBytes, chainId, userId);
    const encoded = family.encode(publicKey, { versionByte: chain.versionByte });
    if (!encoded.address) throw new Error(`Chain ${chainId} produced no address`);

    return {
        chainId,
        chainLabel: chain.label,
        address: encoded.address,
        addressHash: Buffer.from(encoded.hash).toString('hex'),
        encoding: encoded.encoding,
        derivationPath: path ?? derivationPath(chainId, userId),
        explorer: chain.explorer,
        nativeSymbol: chain.nativeSymbol
    };
}

/**
 * Every derivable address for one user, across every chain.
 *
 * Keyed by asset code rather than chain id, because that is what the API answers with: a caller
 * asking "what is the BTC address" should not have to know that BTC lives on the `bitcoin` chain
 * and shares a key with nothing else. Assets that share a chain produce the same address, which
 * is correct and is the reason USDC and ETH agree.
 */
function deriveAll(seedBytes, userId) {
    const out = {};
    for (const assetCode of DERIVABLE_ASSETS) {
        out[assetCode] = deriveAddress(seedBytes, chainForAsset(assetCode), userId);
    }
    return out;
}

module.exports = {
    COIN_TYPES,
    basePathFor,
    derivationPath,
    deriveAddress,
    deriveAll,
    publicKeyAt
};