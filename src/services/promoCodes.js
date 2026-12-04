const pool = require('../config/db');
const { formatUsd } = require('./money');
const promoRequirements = require('./promoRequirements');

const PROMO_CODE_PATTERN = /^[A-Z0-9_-]{2,64}$/;

/**
 * Redeems a promo or bonus code for an authenticated user inside a transaction.
 * Enforces single-use per user via UNIQUE (promo_code_id, user_id), global max_uses, and
 * any eligibility requirements the code was created with.
 */
async function redeemPromoCode(userId, rawCode) {
    const code = String(rawCode || '').trim().toUpperCase();
    if (!code || !PROMO_CODE_PATTERN.test(code)) {
        return { ok: false, status: 400, error: 'Enter a valid promo or bonus code.' };
    }

    // Must run before BEGIN. See the note in `ensureRequirementsSchema`.
    await promoRequirements.ensureRequirementsSchema();

    const client = await pool.connect();
    let settled = false;
    try {
        await client.query('BEGIN');

        const promoRes = await client.query(
            `SELECT id, code, amount, max_uses, uses_count, expires_at, active,
                    min_deposit, min_offers, min_level, min_account_age_days,
                    max_account_age_days, require_verified_email
               FROM promo_codes
              WHERE UPPER(code) = $1
              FOR UPDATE`,
            [code]
        );
        if (promoRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return { ok: false, status: 404, error: 'That promo or bonus code is invalid.' };
        }

        const promo = promoRes.rows[0];
        if (!promo.active) {
            await client.query('ROLLBACK');
            return { ok: false, status: 400, error: 'This promo code is no longer active.' };
        }
        if (promo.expires_at && new Date(promo.expires_at).getTime() <= Date.now()) {
            await client.query('ROLLBACK');
            return { ok: false, status: 400, error: 'This promo code has expired.' };
        }
        if (promo.max_uses !== null && Number(promo.uses_count) >= Number(promo.max_uses)) {
            await client.query('ROLLBACK');
            return { ok: false, status: 400, error: 'This promo code has reached its redemption limit.' };
        }

        // "Already redeemed" is checked before eligibility so a repeat attempt says the useful
        // thing ("you already have this") rather than listing requirements they may have met.
        const existing = await client.query(
            `SELECT 1 FROM promo_redemptions WHERE promo_code_id = $1 AND user_id = $2`,
            [promo.id, userId]
        );
        if (existing.rows.length > 0) {
            await client.query('ROLLBACK');
            return { ok: false, status: 409, error: 'You have already redeemed this promo code.' };
        }

        const requirements = promoRequirements.requirementsFromRow(promo);
        if (promoRequirements.hasRequirements(requirements)) {
            const snapshot = await promoRequirements.getEligibilitySnapshot(client, userId);
            const eligibility = promoRequirements.evaluateEligibility(snapshot, requirements);
            if (!eligibility.ok) {
                await client.query('ROLLBACK');
                const list = eligibility.unmet.join('; ');
                return {
                    ok: false,
                    status: 403,
                    error: `You are not eligible for this code yet. ${list}.`,
                    unmet: eligibility.unmet
                };
            }
        }

        const amount = Number(promo.amount);
        if (!Number.isFinite(amount) || amount <= 0) {
            await client.query('ROLLBACK');
            return { ok: false, status: 500, error: 'Promo code has an invalid reward amount.' };
        }

        const claim = await client.query(
            `INSERT INTO promo_redemptions (promo_code_id, user_id, amount)
             VALUES ($1, $2, $3)
             ON CONFLICT (promo_code_id, user_id) DO NOTHING
             RETURNING id`,
            [promo.id, userId, amount]
        );
        if (claim.rows.length === 0) {
            await client.query('ROLLBACK');
            return { ok: false, status: 409, error: 'You have already redeemed this promo code.' };
        }

        await client.query(
            `UPDATE promo_codes SET uses_count = uses_count + 1 WHERE id = $1`,
            [promo.id]
        );

        const userUpdate = await client.query(
            `UPDATE users SET balance = balance + $1 WHERE id = $2 RETURNING balance`,
            [amount, userId]
        );
        if (userUpdate.rows.length === 0) {
            await client.query('ROLLBACK');
            return { ok: false, status: 404, error: 'Account not found.' };
        }

        await client.query(
            `INSERT INTO balance_transactions (user_id, amount, transaction_type, source_id, description)
             VALUES ($1, $2, 'adjustment', $3, $4)
             ON CONFLICT (transaction_type, source_id) DO NOTHING`,
            [userId, amount, `promo:${promo.id}:${userId}`, `Promo code ${promo.code}`]
        );

        await client.query('COMMIT');
        settled = true;
        client.release();

        return {
            ok: true,
            code: promo.code,
            amount,
            balance: Number(userUpdate.rows[0].balance),
            message: `Redeemed ${promo.code} for $${formatUsd(amount)}!`
        };
    } catch (error) {
        if (!settled) {
            try { await client.query('ROLLBACK'); } catch {}
        }
        console.error('Promo Redeem Error:', error.message);
        return { ok: false, status: 500, error: 'Could not redeem code right now. Please try again.' };
    } finally {
        if (!settled) client.release();
    }
}

module.exports = { redeemPromoCode };
