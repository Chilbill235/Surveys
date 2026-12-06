require('dotenv').config();
const jwt = require('jsonwebtoken');
const pool = require('../src/config/db');

const BASE = process.env.BASE_URL || 'http://localhost:3101';
let userId = null;
const failures = [];
function expect(ok, label, extra) {
    console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${extra === undefined ? '' : ' -> ' + JSON.stringify(extra)}`);
    if (!ok) failures.push(label);
}

async function call(method, path, token, body) {
    const response = await fetch(BASE + path, {
        method,
        headers: {
            Authorization: `Bearer ${token}`,
            ...(body ? { 'Content-Type': 'application/json' } : {})
        },
        body: body ? JSON.stringify(body) : undefined
    });
    let payload = null;
    try { payload = await response.json(); } catch { /* empty */ }
    return { status: response.status, payload };
}

(async () => {
    const created = await pool.query(
        "INSERT INTO users (username, email, balance) VALUES ($1, $2, 0) RETURNING id, token_version",
        ['wallettest' + Date.now(), `wallet_defaults_${Date.now()}@example.com`]
    );
    userId = created.rows[0].id;
    const token = jwt.sign(
        { sub: String(userId), ver: Number(created.rows[0].token_version || 0) },
        process.env.JWT_SECRET,
        { expiresIn: '1h', issuer: 'offer-network-api', algorithm: 'HS256' }
    );

    const initial = await call('GET', '/api/user/wallet-settings', token);
    expect(initial.status === 200, 'wallet settings load', initial.status);
    expect(initial.payload?.defaultDepositCoin === null && initial.payload?.autoCopyAddress === false,
        'a new account has no coin defaults', initial.payload);

    const saved = await call('PATCH', '/api/user/wallet-settings', token, {
        defaultDepositCoin: 'btc',
        defaultWithdrawCoin: 'ETH',
        defaultNetwork: 'bitcoin',
        autoCopyAddress: true,
        hideEmptyBalances: true,
        showFiatValues: false,
        sounds: true,
        requireWithdrawalCode: false
    });
    expect(saved.status === 200, 'wallet defaults save', saved.status);
    expect(saved.payload?.defaultDepositCoin === 'BTC', 'the deposit coin is stored upper-case', saved.payload?.defaultDepositCoin);
    expect(saved.payload?.defaultWithdrawCoin === 'ETH', 'the withdrawal coin is stored', saved.payload?.defaultWithdrawCoin);
    expect(saved.payload?.defaultNetwork === 'bitcoin', 'the network is stored as a slug', saved.payload?.defaultNetwork);
    expect(saved.payload?.autoCopyAddress === true, 'auto-copy is stored', saved.payload?.autoCopyAddress);
    expect(saved.payload?.hideEmptyBalances === true, 'the existing switches still save', saved.payload?.hideEmptyBalances);
    expect(saved.payload?.showFiatValues === false && saved.payload?.sounds === true && saved.payload?.requireWithdrawalCode === false,
        'every preference switch saves in one request', saved.payload);

    const reread = await call('GET', '/api/user/wallet-settings', token);
    expect(reread.payload?.defaultDepositCoin === 'BTC' && reread.payload?.defaultNetwork === 'bitcoin',
        'the saved defaults are read back', reread.payload);

    const invalid = await call('PATCH', '/api/user/wallet-settings', token, { defaultDepositCoin: 'NOPE' });
    expect(invalid.status === 400, 'an unsupported coin is refused', invalid.status);

    const cleared = await call('PATCH', '/api/user/wallet-settings', token, {
        defaultDepositCoin: null,
        defaultWithdrawCoin: '',
        defaultNetwork: null,
        autoCopyAddress: false
    });
    expect(cleared.payload?.defaultDepositCoin === null && cleared.payload?.defaultWithdrawCoin === null
        && cleared.payload?.defaultNetwork === null && cleared.payload?.autoCopyAddress === false,
        'defaults can be cleared again', cleared.payload);

    await pool.query('DELETE FROM users WHERE id = $1', [userId]);
    userId = null;
    console.log('cleanup done');
    await pool.end();
    if (failures.length) process.exit(1);
})().catch(async (error) => {
    console.error('WALLET DEFAULTS TEST FAILED', error);
    try {
        if (userId) await pool.query('DELETE FROM users WHERE id = $1', [userId]);
    } catch { /* best effort */ }
    await pool.end();
    process.exit(1);
});
