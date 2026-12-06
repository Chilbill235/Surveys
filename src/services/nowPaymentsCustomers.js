const pool = require('../config/db');
const nowPayments = require('./nowPayments');

/**
 * The customer record behind a deposit.
 *
 * ## What the provider actually has
 *
 * `POST /v1/payment` has `order_id` and `order_description` and no customer field, so a
 * payment on its own says nothing about who paid. The only customer object NOWPayments
 * exposes is a Custody sub-partner (`POST /v1/sub-partner/balance`), whose sole identity
 * field is a name -- explicitly not an email -- and whose deposits settle into a separate
 * sub-account balance rather than the master balance this app credits.
 *
 * That is why this module does two different things:
 *
 *   1. It records the payer here, with the account details as they were at first deposit.
 *      That record always exists, needs no provider feature, and is the one a support
 *      question is actually answered from.
 *   2. It creates the provider-side customer, so their dashboard has the player, but only
 *      when `NOWPAYMENTS_CUSTOMERS=true`. Creating accounts at a payment provider is an
 *      external, hard-to-undo side effect, and doing it silently could fail (the product is
 *      not enabled on every account) or create a shadow ledger nobody asked for. The switch
 *      is the operator saying they have Extended Custody and want it.
 *
 * ## Why nothing here may throw
 *
 * This runs after a deposit has been credited. A customer-registry problem is bookkeeping;
 * failing the caller would turn a successful payment into a 500, and the provider would
 * retry a webhook for money that has already been credited.
 */

/** The provider's name for a player. Unique, 30 characters, and never an email. */
function customerNameFor(userId) {
    const id = Number(userId);
    if (!Number.isInteger(id) || id <= 0) return null;
    return `hb-${id}`;
}

/** Whether provider-side customer creation is switched on for this deployment. */
function customersEnabled() {
    return nowPayments.customersEnabled();
}

/** The stored record for a player, or null. */
async function findCustomer(userId) {
    const id = Number(userId);
    if (!Number.isInteger(id) || id <= 0) return null;
    const result = await pool.query(
        `SELECT user_id, customer_name, provider_customer_id, status, last_error,
                email, username, display_name, first_deposit_at, created_at, updated_at,
                attempted_at, synced_at
           FROM nowpayments_customers
          WHERE user_id = $1`,
        [id]
    );
    return result.rows[0] || null;
}

/**
 * Creates the local record if it is missing, from the account as it is right now.
 *
 * `ON CONFLICT DO NOTHING` rather than a read-then-write: two deposits confirming at the
 * same moment would both find nothing and both insert, and the primary key is what makes
 * one of them the record. The loser reads back the winner's row.
 */
async function ensureCustomerRecord(userId) {
    const id = Number(userId);
    const name = customerNameFor(id);
    if (!name) return null;

    const existing = await findCustomer(id);
    if (existing) return existing;

    const account = await pool.query(
        'SELECT id, email, username, display_name FROM users WHERE id = $1',
        [id]
    );
    if (account.rows.length === 0) return null;
    const user = account.rows[0];

    const inserted = await pool.query(
        `INSERT INTO nowpayments_customers
             (user_id, customer_name, email, username, display_name, first_deposit_at)
         VALUES ($1, $2, $3, $4, $5, NOW())
         ON CONFLICT (user_id) DO NOTHING
         RETURNING user_id, customer_name, provider_customer_id, status, last_error,
                   email, username, display_name, first_deposit_at, created_at, updated_at,
                   attempted_at, synced_at`,
        [id, name, user.email || null, user.username || null, user.display_name || null]
    );
    return inserted.rows[0] || findCustomer(id);
}

/** After a failed provider call, do not ask again on every deposit. */
const RETRY_AFTER_MS = 60 * 60 * 1000;

/**
 * Records the player and, when enabled, creates their provider customer account.
 *
 * Returns the stored row (or null when the user does not exist). Never throws: the caller is
 * a credit path, and this is bookkeeping.
 */
async function ensureNowPaymentsCustomer(userId) {
    try {
        const row = await ensureCustomerRecord(userId);
        if (!row) return null;
        if (row.provider_customer_id) return row;

        if (!customersEnabled()) {
            // Deliberately does not write a terminal status. Turning the switch on later has to
            // be enough; a row parked at `disabled` would need a migration to retry.
            return row;
        }
        if (!nowPayments.payoutsConfigured()) {
            // The sub-partner endpoint authenticates with the same JWT the payout flow uses.
            // Without those credentials this cannot succeed, and saying so once in the log is
            // more useful than a failed request per deposit.
            if (row.status !== 'unavailable') {
                await pool.query(
                    `UPDATE nowpayments_customers
                        SET status = 'unavailable',
                            last_error = 'NOWPAYMENTS_EMAIL and NOWPAYMENTS_PASSWORD are required to create a provider customer.',
                            updated_at = NOW()
                      WHERE user_id = $1 AND provider_customer_id IS NULL`,
                    [row.user_id]
                );
            }
            return findCustomer(row.user_id);
        }

        if (row.status === 'failed' && row.attempted_at &&
            Date.now() - new Date(row.attempted_at).getTime() < RETRY_AFTER_MS) {
            return row;
        }

        try {
            const created = await nowPayments.createSubPartner(row.customer_name);
            const updated = await pool.query(
                `UPDATE nowpayments_customers
                    SET provider_customer_id = $2,
                        status = 'created',
                        last_error = NULL,
                        attempted_at = NOW(),
                        synced_at = NOW(),
                        updated_at = NOW()
                  WHERE user_id = $1
                  RETURNING user_id, customer_name, provider_customer_id, status, last_error,
                            email, username, display_name, first_deposit_at, created_at,
                            updated_at, attempted_at, synced_at`,
                [row.user_id, created.id]
            );
            return updated.rows[0] || findCustomer(row.user_id);
        } catch (error) {
            const message = String(error?.message || 'Unknown error').slice(0, 500);
            await pool.query(
                `UPDATE nowpayments_customers
                    SET status = 'failed',
                        last_error = $2,
                        attempted_at = NOW(),
                        updated_at = NOW()
                  WHERE user_id = $1 AND provider_customer_id IS NULL`,
                [row.user_id, message]
            ).catch(() => {});
            console.warn(`NOWPayments customer ${row.customer_name} could not be created: ${message}`);
            return findCustomer(row.user_id);
        }
    } catch (error) {
        console.warn(`NOWPayments customer record for user ${userId} failed: ${error.message}`);
        return null;
    }
}

/**
 * The customer registry for the owner dashboard.
 *
 * Joined to `users` for the *current* balance and account state, while the identity columns
 * come from the snapshot on this table. A deposit count is included because "how many times
 * has this person paid us" is the first question anyone opens this list to answer.
 */
async function listCustomers({ limit = 100, status = null } = {}) {
    const bounded = Math.min(Math.max(Number(limit) || 100, 1), 500);
    const params = [bounded];
    let filter = '';
    if (status) {
        params.push(String(status));
        filter = `WHERE c.status = $${params.length}`;
    }
    const result = await pool.query(
        `SELECT c.user_id, c.customer_name, c.provider_customer_id, c.status, c.last_error,
                c.email, c.username, c.display_name, c.first_deposit_at, c.created_at,
                c.updated_at, c.synced_at,
                u.balance, u.account_status,
                (SELECT COUNT(*)::int FROM deposits d
                  WHERE d.user_id = c.user_id AND d.credited_at IS NOT NULL) AS deposit_count
           FROM nowpayments_customers c
           JOIN users u ON u.id = c.user_id
           ${filter}
          ORDER BY c.created_at DESC, c.user_id DESC
          LIMIT $1`,
        params
    );
    return result.rows.map((row) => ({
        userId: Number(row.user_id),
        customerName: row.customer_name,
        providerCustomerId: row.provider_customer_id || null,
        status: row.status,
        lastError: row.last_error || null,
        email: row.email || null,
        username: row.username || null,
        displayName: row.display_name || null,
        firstDepositAt: row.first_deposit_at ? new Date(row.first_deposit_at).toISOString() : null,
        createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
        syncedAt: row.synced_at ? new Date(row.synced_at).toISOString() : null,
        balance: Number(row.balance || 0),
        accountStatus: row.account_status || 'active',
        depositCount: Number(row.deposit_count || 0),
    }));
}

/** Whether provider-side creation is available, for the owner dashboard's status line. */
function customerSyncStatus() {
    return {
        enabled: customersEnabled(),
        credentials: nowPayments.payoutsConfigured(),
        reason: !customersEnabled()
            ? 'Set NOWPAYMENTS_CUSTOMERS=true to create a NOWPayments sub-partner for each depositor.'
            : (!nowPayments.payoutsConfigured()
                ? 'NOWPAYMENTS_EMAIL and NOWPAYMENTS_PASSWORD are required.'
                : null),
    };
}

module.exports = {
    customerNameFor,
    customersEnabled,
    customerSyncStatus,
    findCustomer,
    ensureCustomerRecord,
    ensureNowPaymentsCustomer,
    listCustomers,
};
