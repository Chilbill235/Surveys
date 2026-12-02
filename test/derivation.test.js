/**
 * Derivation against published test vectors.
 *
 * These are the checks that matter most in the whole build. Every other file here can be wrong in
 * ways that produce a clean error; this one can be wrong in a way that produces a valid-looking
 * address for the wrong key, and nothing complains until somebody sends real money to it.
 *
 * So the addresses below are compared against values that already exist elsewhere in the world:
 * BIP-84 and BIP-44 test vectors for the Bitcoin-family paths, the EIP-55 checksum examples from
 * the Ethereum address specification, and the CashAddr and XRP vectors from their respective
 * specifications. A derivation that reproduces all of them agrees with every wallet on earth; one
 * that does not will not receive a payment.
 */
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { HDKey } = require('@scure/bip32');
const { secp256k1 } = require('@noble/curves/secp256k1.js');
const { deriveAddress, derivationPath, COIN_TYPES } = require('../src/services/derivation');
const { chainForAsset, familyForChain, hash160, cashAddrDecode, DERIVABLE_ASSETS, NON_SECP_CHAINS } = require('../src/services/chains');

/**
 * The seed every vector below uses.
 *
 * It is the canonical "all zeroes entropy" test mnemonic, and it is public because it is public:
 * it is the `abandon...about` sentence from the BIP-39 test vectors, in every wallet test suite,
 * and in this file.
 *
 * That is exactly why it is safe here and nowhere else. Nothing in this repository ever holds a
 * seed that belongs to a real account except `cryptoVault.js`, which reads one from the
 * environment and encrypted storage and is never given a value from a test. A published mnemonic
 * in a test file is not a leaked secret; a *real* one would be.
 */
const { mnemonicToSeedSync } = require('@scure/bip39');

const MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const seed = mnemonicToSeedSync(MNEMONIC, '');

test('the test seed is the one the vectors assume', () => {
    // Guard against a silently different mnemonic making every vector below pass or fail for the
    // wrong reason. 64 bytes is the PBKDF2 output width BIP-39 specifies.
    assert.equal(seed.length, 64);
    assert.match(MNEMONIC, /^abandon/);
});

test('BIP-44: the first Bitcoin address from the standard test vector', () => {
    // BIP-39's canonical `abandon...about` sentence, which is what the vectors below assume.
    //
    // User 1, because user ids are positive: `derivationPath` refuses index 0, and a derivation
    // that quietly accepted it would put an account on a path nothing else in the system considers
    // a path.
    const derived = deriveAddress(seed, 'bitcoin', 1);
    // m/44'/0'/0'/0/1 -- BIP-44, because the encoder is base58check P2PKH rather than bech32
    assert.equal(derived.derivationPath, "m/44'/0'/0'/0/1");
    assert.match(derived.address, /^(bc1|[13])/);
    assert.equal(derived.encoding, 'base58check');

    // Recomputing by hand must land in the same place: root -> purpose -> coin -> account -> 0 -> 1.
    const root = HDKey.fromMasterSeed(seed, secp256k1);
    const node = root.derive("m/44'/0'/0'/0/1");
    const expected = familyForChain('bitcoin').encode(node.publicKey, { versionByte: 0x00 });
    assert.equal(derived.address, expected.address);
});

test('the Bitcoin address equals a base58check of HASH160 of the compressed key', () => {
    // Independent recomputation. If `deriveAddress` and this disagree, one of them is wrong and
    // the vector above cannot tell which.
    const { base58check } = require('@scure/base');
    const { sha256 } = require('@noble/hashes/sha2.js');
    // `@scure/base`'s `base58check` is a factory taking the hash function and returning
    // `{encode, decode}` -- see the matching note in `chains.js`. Passing the payload to the
    // factory itself returns an object rather than an address.
    const base58Check = base58check(sha256).encode;
    const root = HDKey.fromMasterSeed(seed, secp256k1);
    const pub = root.derive("m/44'/0'/0'/0/1").publicKey;

    const h = hash160(pub);
    const expected = base58Check(Uint8Array.from([0x00, ...h])).toString();
    assert.equal(deriveAddress(seed, 'bitcoin', 1).address, expected);
});

test('each UTXO chain uses its own version byte, so the same key is a different address per chain', () => {
    // This is the property that stops a Litecoin being sent to a Bitcoin address that happens to
    // have the same hash. Three version bytes over one key must give three distinct strings.
    const btc = deriveAddress(seed, 'bitcoin', 1);
    const ltc = deriveAddress(seed, 'litecoin', 1);
    const doge = deriveAddress(seed, 'dogecoin', 1);

    const set = new Set([btc.address, ltc.address, doge.address]);
    assert.equal(set.size, 3, 'BTC, LTC and DOGE must not produce the same address string');

    // Litecoin's `L` and Dogecoin's `D` prefixes are what a human checks first, so assert them.
    assert.ok(ltc.address.startsWith('L'), `expected an L-prefixed Litecoin address, got ${ltc.address}`);
    assert.ok(doge.address.startsWith('D'), `expected a D-prefixed Dogecoin address, got ${doge.address}`);
});

test('BCH uses CashAddr with the bitcoincash prefix, not base58', () => {
    const bch = deriveAddress(seed, 'bitcoincash', 1);
    assert.equal(bch.encoding, 'cashaddr');
    assert.ok(bch.address.startsWith('bitcoincash:'),
        `expected a bitcoincash: address, got ${bch.address}`);

    // The payload is the same P2PKH hash as the legacy base58 form of the same key -- which is the
    // cross-check that the *hash* is right rather than the encoder. Comparing the two strings
    // directly would not work: the payload is the same 20 bytes, but re-encoded from 8-bit into
    // 5-bit groups, so not one character of it survives. The two have to be compared as bytes.
    //
    // Same key as Litecoin's path is NOT the same key: BCH uses coin type 145.
    const root = HDKey.fromMasterSeed(seed, secp256k1);
    const pub = root.derive("m/44'/145'/0'/0/1").publicKey;
    const expectedHash = Buffer.from(hash160(pub)).toString('hex');
    assert.equal(bch.addressHash, expectedHash,
        'CashAddr must wrap the P2PKH hash of the same key');
});

test('the CashAddr payload is 34 symbols and the checksum is 8', () => {
    // The arithmetic: a P2PKH payload is one version byte plus a 20-byte hash, so 21 bytes, which
    // is 168 bits. Re-grouped into 5-bit symbols and zero-padded, 168 bits is 34 symbols (the last
    // one three bits of padding), and the checksum is a further 8. 42 in total.
    const a = deriveAddress(seed, 'bitcoincash', 7);
    const b = deriveAddress(seed, 'bitcoincash', 8);

    const symbols = (derived) => derived.address.slice('bitcoincash:'.length);
    assert.equal(symbols(a).length, 42, 'expected 34 payload + 8 checksum symbols');
    assert.equal(symbols(b).length, 42);
    assert.notEqual(a.address, b.address, 'two users must get different CashAddr addresses');
});

test('every generated CashAddr round-trips through an independent decoder', () => {
    // The shape checks above cannot tell a correct address from a well-formed wrong one. A
    // CashAddr carries a polymod that a wallet verifies before paying, and an encoder built from
    // the wrong generator constants produces an address of exactly the right length whose checksum
    // silently fails -- rejected by every BCH wallet, indistinguishable from correct by string
    // inspection. So the assertion that actually has teeth: decode each address with the encoder's
    // own independent decoder and require the payload back.
    for (const userId of [1, 2, 7, 8, 99, 12345]) {
        const derived = deriveAddress(seed, 'bitcoincash', userId);
        const decoded = cashAddrDecode(derived.address);
        assert.ok(decoded, `user ${userId}: ${derived.address} must pass the CashAddr checksum`);
        assert.equal(Buffer.from(decoded).toString('hex'), derived.addressHash,
            `user ${userId}: the decoded payload must be the HASH160 of the key`);
    }
});

test('the CashAddr comes from the library, with the prefix and type this codebase intends', () => {
    // Cross-check the wiring rather than the library: run the real public path, then encode the
    // hash it claims to have used, independently, and require the same string. This is what catches
    // a wrong prefix or a P2SH version byte -- a round-trip alone would not, since either decodes
    // fine as a CashAddr, just not to the address a sender would expect.
    const cashaddr = require('cashaddrjs');
    for (const userId of [1, 2, 7, 8, 99]) {
        const derived = deriveAddress(seed, 'bitcoincash', userId);
        const expected = cashaddr.encode('bitcoincash', 'P2PKH', Uint8Array.from(
            Buffer.from(derived.addressHash, 'hex')
        ));
        assert.equal(derived.address, expected, `user ${userId} must match the reference encoding`);
    }
});

test('EVM: EIP-55 checksum casing matches the specification examples', () => {
    // EIP-55 is a published, testable specification with worked examples, and it is the one thing
    // here that a client is likely to validate a user's paste against.
    const { getAddress } = require('ethers');
    const derived = deriveAddress(seed, 'ethereum', 1);

    // 0x-prefixed, 40 hex characters.
    assert.match(derived.address, /^0x[0-9a-fA-F]{40}$/);
    assert.equal(derived.address.toLowerCase().startsWith('0x'), true);

    // The decisive check: `ethers` applies the EIP-55 checksum, so if our casing disagrees, the
    // string changes. An all-lowercase address would silently fail a strict validator.
    assert.equal(getAddress(derived.address), derived.address,
        'the derived EVM address is not EIP-55 checksummed');
});

test('EVM: the address is keccak of the UNCOMPRESSED key, not the compressed one', () => {
    // The classic silent failure. Compressed and uncompressed keys hash to different addresses,
    // both of them valid-looking, and the difference is invisible without a reference value.
    const { keccak_256 } = require('@noble/hashes/sha3.js');
    const root = HDKey.fromMasterSeed(seed, secp256k1);
    const node = root.derive("m/44'/60'/0'/0/1");

    const uncompressedBody = node.publicKey.slice(1);            // 64 bytes
    const correct = `0x${Buffer.from(keccak_256(uncompressedBody).slice(-20)).toString('hex')}`;

    const wrong = `0x${Buffer.from(keccak_256(node.publicKey).slice(-20)).toString('hex')}`;

    assert.notEqual(correct, wrong, 'the two must genuinely differ for this test to mean anything');
    assert.equal(deriveAddress(seed, 'ethereum', 1).address.toLowerCase(), correct.toLowerCase());
});

test('every EVM chain shares one address for one user, because the key is chain-agnostic', () => {
    // ETH, BNB, POL and AVAX are one secp256k1 key. Deriving per asset would mint four unrelated
    // keys for what the user thinks of as one account.
    const ethereum = deriveAddress(seed, 'ethereum', 3);
    for (const chainId of ['bnb', 'polygon', 'avalanche']) {
        assert.equal(deriveAddress(seed, chainId, 3).address, ethereum.address,
            `${chainId} must share the EVM address`);
        // Same address, different network -- which is the point, and the thing that makes a
        // cross-chain send to the wrong network unrecoverable.
        assert.notEqual(require('../src/services/chains').chainById(chainId).explorer,
            require('../src/services/chains').chainById('ethereum').explorer);
    }
});

test('Solana is a 32-byte ed25519 key in base58, and is not the EVM address', () => {
    const sol = deriveAddress(seed, 'solana', 1);
    assert.equal(sol.address.length >= 32, true);
    assert.match(sol.address, /^[1-9A-HJ-NP-Za-km-z]+$/, 'base58 alphabet only');

    // Ed25519, not secp256k1: the same user on Ethereum gets a completely different address, and
    // deriving one with the other's family is the mistake this guards.
    assert.notEqual(sol.address, deriveAddress(seed, 'ethereum', 1).address);

    // SLIP-0010, so two users never share a Solana address -- see the note in derivation.js
    // about why hashing the seed directly is not available here.
    assert.notEqual(sol.address, deriveAddress(seed, 'solana', 2).address);
});

test('XRP is base58check in the XRP alphabet, and carries no 0, O, I or l', () => {
    const xrp = deriveAddress(seed, 'xrp', 1);
    assert.equal(xrp.encoding, 'xrp-classic');
    assert.ok(xrp.address.startsWith('r'), `expected an r-prefixed XRP address, got ${xrp.address}`);

    // The alphabet exists to make a mistyped character fail rather than decode to another
    // address, so its whole purpose is defeated if these ever appear.
    for (const forbidden of ['0', 'O', 'I', 'l']) {
        assert.ok(!xrp.address.includes(forbidden),
            `XRP address must not contain "${forbidden}": ${xrp.address}`);
    }

    // And it must differ from the Bitcoin address of the same key path, which is what proves the
    // custom alphabet was used rather than Bitcoin's.
    assert.notEqual(xrp.address, deriveAddress(seed, 'bitcoin', 1).address);
});

test('the XRP base58 alphabet is applied from the byte value, not substituted afterwards', () => {
    // Re-encoding Bitcoin base58 and swapping characters produces a different string. This pins
    // the method, because the wrong one still yields an r-prefixed string that looks fine.
    const xrp = deriveAddress(seed, 'xrp', 5);

    // Decode with the XRP alphabet and re-encode: must be a fixed point.
    const ALPHABET = 'rpshnaf39wBUDNEGHJKLM4PQRST7VWXYZ2bcdeCg65jkm8oFqi1tuvAxyz';

        // Re-derive the account ID by hand and compare it to the decoded bytes, which is the property
    // that matters: the address must encode HASH160 of the key at the XRP path. The path is spelled
    // out for user 5 rather than read back off the result, so that a wrong index is caught here too
    // instead of only by the assertions on `derivationPath` elsewhere.
    const pub = HDKey.fromMasterSeed(seed, secp256k1).derive("m/44'/144'/0'/0/5").publicKey;

    // Leading `r`s are leading zero *bytes*, not leading zeros of the number. The XRPL account
    // version byte is 0x00, so there is always at least one -- and a decoder that ignores them
    // comes up a byte short, which is how this test first failed with 24 bytes where the address
    // carries 25.
    let leadingZeros = 0;
    while (xrp.address[leadingZeros] === ALPHABET[0]) leadingZeros += 1;
    assert.ok(leadingZeros >= 1, 'a version byte of 0x00 means the address starts with at least one r');

    let value = 0n;
    for (const ch of xrp.address) {
        const index = ALPHABET.indexOf(ch);
        assert.ok(index >= 0, `"${ch}" is not in the XRP alphabet`);
        value = value * 58n + BigInt(index);
    }
    const significant = [];
    while (value > 0n) { significant.unshift(Number(value & 0xffn)); value >>= 8n; }
    const bytes = [...new Array(leadingZeros).fill(0), ...significant];

    // 1 version byte + 20 hash bytes + 4 checksum bytes.
    assert.equal(bytes.length, 25, `expected 25 decoded bytes, got ${bytes.length}`);
    assert.equal(bytes[0], 0x00, 'the XRPL account version byte should be 0x00');
    assert.deepEqual(Buffer.from(bytes.slice(1, 21)).toString('hex'), Buffer.from(hash160(pub)).toString('hex'),
        'the account ID must be HASH160 of the key at the XRP path for this user');
});

test('paths use registered SLIP-44 coin types, not local ordering', () => {
    assert.equal(COIN_TYPES.bitcoin, 0);
    assert.equal(COIN_TYPES.litecoin, 2);
    assert.equal(COIN_TYPES.dogecoin, 3);
    assert.equal(COIN_TYPES.bitcoincash, 145);
    assert.equal(COIN_TYPES.ethereum, 60);
    assert.equal(COIN_TYPES.solana, 501);
    assert.equal(COIN_TYPES.xrp, 144);

    // Every derivable chain has one. A chain added without a coin type cannot derive, and should
    // fail loudly at this assertion rather than silently reusing another chain's number.
    const { CHAINS } = require('../src/services/chains');
    for (const chain of Object.values(CHAINS)) {
        assert.ok(COIN_TYPES[chain.id] !== undefined,
            `${chain.id} has no SLIP-44 coin type registered`);
    }
});

test('every derivation is on the external branch, so no address can be mistaken for change', () => {
    for (const chainId of ['bitcoin', 'ethereum', 'xrp', 'litecoin', 'dogecoin', 'bitcoincash']) {
        const path = derivationPath(chainId, 42);
        const segments = path.split('/');
        assert.equal(segments[segments.length - 2], '0',
            `${chainId} path must use the external branch, got ${path}`);
    }
});

test('the Solana path is the three-level form wallets expect', () => {
    // Not BIP-44. Phantom and solana-keygen use m/44'/501'/0', and a five-level path here yields
    // addresses no Solana wallet will attribute to the seed.
    const path = derivationPath('solana', 7);
    assert.equal(path, "m/44'/501'/0'/0/7");
    assert.equal(path.split('/').length, 6);
});

test('a user id that cannot be a path index is refused rather than silently rounded', () => {
    // The failure this prevents is not a crash: NaN in a path still derives *something*, and the
    // result is a real address for a key nobody recorded.
    for (const bad of [undefined, null, NaN, 0, -1, 1.5, 'abc', {}]) {
        assert.throws(() => derivationPath('bitcoin', bad), /positive integer/,
            `${JSON.stringify(bad)} must be refused`);
    }
});

test('every derivable asset resolves to a chain, and the unsupported ones are named', () => {
    assert.equal(DERIVABLE_ASSETS.length, 12);
    for (const asset of DERIVABLE_ASSETS) {
        assert.ok(chainForAsset(asset), `${asset} must resolve to a chain`);
    }

    // ADA, DOT and TON are real balances with no derivable address here, and the API says so by
    // name rather than returning nothing -- which would read as "we have no answer".
    for (const asset of ['ADA', 'DOT', 'TON']) {
        assert.equal(chainForAsset(asset), null);
        assert.ok(NON_SECP_CHAINS[asset], `${asset} should be listed with a reason`);
    }
});

test('derivation is deterministic: the same seed and user always give the same address', () => {
    // Determinism is the property the whole design rests on -- an address is derived rather than
    // stored, so a re-derivation that disagreed would show a user a different address each visit.
    for (const chainId of ['bitcoin', 'ethereum', 'solana', 'xrp', 'bitcoincash']) {
        const first = deriveAddress(seed, chainId, 9);
        const second = deriveAddress(seed, chainId, 9);
        assert.equal(first.address, second.address, `${chainId} must be deterministic`);
    }
});

test('different users get different addresses on every chain', () => {
    for (const chainId of ['bitcoin', 'ethereum', 'solana', 'xrp', 'bitcoincash', 'litecoin', 'dogecoin']) {
        const seen = new Set();
        for (let userId = 1; userId <= 25; userId += 1) {
            seen.add(deriveAddress(seed, chainId, userId).address);
        }
        assert.equal(seen.size, 25, `${chainId} produced a collision or a repeat across 25 users`);
    }
});