'use strict';

/**
 * The money side of a casino round, in whichever currency the player selected.
 *
 * The games are all priced in USD: their limits, history and XP are dollar figures. A crypto
 * selection changes the ledger the round settles against, not the price of the round. The rate is
 * the one the account already carries for that holding (`fiat_amount / amount`, established when
 * the coin was credited), because this application has no live exchange-rate source and inventing
 * one here would move a player's balance for reasons the page cannot explain.
 */

const { assetForCode } = require('./depositAssets');

const USD = 'USD';
const COIN_PRECISION = 1e8;
const FIAT_PRECISION = 100;

function normalizeCurrency(value) {
    const code = String(value || USD).trim().toUpperCase();
    if (code === USD) return USD;
    return assetForCode(code) ? code : null;
}

function roundCoin(value) {
    const n = Number(value);
    return Number.isFinite(n) ? Math.round((n + Number.EPSILON) * COIN_PRECISION) / COIN_PRECISION : 0;
}

function roundFiat(value) {
    const n = Number(value);
    return Number.isFinite(n) ? Math.round((n + Number.EPSILON) * FIAT_PRECISION) / FIAT_PRECISION : 0;
}

/** The account's cash and its holding in one currency, after any write in this transaction. */
async function readState(client, userId, currency) {
    const cashResult = await client.query('SELECT balance FROM users WHERE id = $1', [userId]);
    const cashBalance = roundFiat(cashResult.rows[0]?.balance ?? 0);
    if (currency === USD) {
        return {
            currency: USD,
            rate: 1,
            fiatBalance: cashBalance,
            coinBalance: cashBalance,
            cashBalance
        };
    }

    const holding = await client.query(
        'SELECT amount, fiat_amount FROM user_coin_balances WHERE user_id = $1 AND asset_code = $2',
        [userId, currency]
    );
    const row = holding.rows[0];
    const coinBalance = roundCoin(row?.amount ?? 0);
    const fiatBalance = roundFiat(row?.fiat_amount ?? 0);
    return {
        currency,
        rate: coinBalance > 0 && fiatBalance > 0 ? coinBalance / fiatBalance : 0,
        fiatBalance,
        coinBalance,
        cashBalance
    };
}

/**
 * Takes a USD-priced wager out of the selected ledger. Returns the rate that was in force at
 * debit time, which is the rate the payout must be credited at: a win cannot be worth more coins
 * than the stake was because a later read produced a different average.
 */
async function debit(client, userId, currency, wagerUsd) {
    const wager = roundFiat(wagerUsd);
    if (currency === USD) {
        const debit = await client.query(
            'UPDATE users SET balance = balance - $1 WHERE id = $2 AND balance >= $1 RETURNING balance',
            [wager, userId]
        );
        if (!debit.rows.length) return { ok: false, error: 'Insufficient balance.' };
        return { ok: true, rate: 1, coinAmount: wager, state: await readState(client, userId, USD) };
    }

    const holding = await client.query(
        `SELECT amount, fiat_amount
           FROM user_coin_balances
          WHERE user_id = $1 AND asset_code = $2
          FOR UPDATE`,
        [userId, currency]
    );
    if (!holding.rows.length) return { ok: false, error: `You have no ${currency} balance.` };
    const amount = Number(holding.rows[0].amount);
    const fiat = Number(holding.rows[0].fiat_amount);
    if (!Number.isFinite(fiat) || fiat <= 0) {
        return { ok: false, error: `No USD value is available for ${currency}, so it cannot be staked yet.` };
    }
    if (!Number.isFinite(amount) || amount <= 0) {
        return { ok: false, error: `You have no ${currency} balance.` };
    }
    if (wager > fiat + 0.000001) {
        return { ok: false, error: `Insufficient ${currency} balance.` };
    }

    const rate = amount / fiat;
    // A full-holding bet takes the last of the coin rather than leaving a sub-satoshi speck
    // behind, and every other bet is rounded to the ledger's eight-decimal precision.
    const coinAmount = wager >= fiat - 0.005 ? amount : roundCoin(wager * rate);
    if (!(coinAmount > 0)) {
        return { ok: false, error: `That bet is smaller than one unit of ${currency}. Raise the bet.` };
    }

    await client.query(
        `UPDATE user_coin_balances
            SET amount = GREATEST(amount - $1, 0),
                fiat_amount = GREATEST(COALESCE(fiat_amount, 0) - $2, 0),
                updated_at = NOW()
          WHERE user_id = $3 AND asset_code = $4`,
        [Math.min(coinAmount, amount), wager, userId, currency]
    );
    return {
        ok: true,
        rate,
        coinAmount: Math.min(coinAmount, amount),
        state: await readState(client, userId, currency)
    };
}

/** Credits a settled payout back into the same ledger, at the rate the stake was taken at. */
async function credit(client, userId, currency, payoutUsd, rate) {
    const payout = roundFiat(payoutUsd);
    if (payout <= 0) return readState(client, userId, currency);

    if (currency === USD) {
        await client.query('UPDATE users SET balance = balance + $1 WHERE id = $2', [payout, userId]);
        return readState(client, userId, USD);
    }

    const coinAmount = roundCoin(payout * Number(rate || 0));
    if (!(coinAmount > 0)) return readState(client, userId, currency);
    await client.query(
        `INSERT INTO user_coin_balances (user_id, asset_code, amount, fiat_amount, updated_at)
         VALUES ($1, $2, $3, $4, NOW())
         ON CONFLICT (user_id, asset_code) DO UPDATE
         SET amount = user_coin_balances.amount + EXCLUDED.amount,
             fiat_amount = COALESCE(user_coin_balances.fiat_amount, 0) + EXCLUDED.fiat_amount,
             updated_at = NOW()`,
        [userId, currency, coinAmount, payout]
    );
    return readState(client, userId, currency);
}

module.exports = {
    USD,
    normalizeCurrency,
    readState,
    debit,
    credit,
    roundCoin,
    roundFiat
};
