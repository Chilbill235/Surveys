-- 071: crypto deposits belong in the coin wallet
--
-- A crypto deposit was credited to `users.balance` (USD cash) and to `user_coin_balances`.
-- That made one deposit spendable twice, once from the USD wallet and once from the coin
-- wallet. The credit paths now put a crypto deposit into the coin wallet only.
--
-- `coin_credited` is the amount already added to `user_coin_balances`. It is separate from
-- `actually_paid` because the permanent-address path records the arrival before it credits
-- it, so using `actually_paid` as the running total made the deltas zero. That is why a
-- confirmed SOL deposit could exist with an empty coin wallet.

ALTER TABLE deposits
    ADD COLUMN IF NOT EXISTS coin_credited NUMERIC(24, 8) NOT NULL DEFAULT 0;

-- Repair deposits credited by the old path. The money is moved, not duplicated: the USD
-- value that was put into cash is taken back out and the same value is recorded against the
-- coin holding. The migration only performs the move when the cash balance can cover it,
-- so a player who already spent the duplicate is left for an operator rather than pushed
-- into a negative balance.
DO $$
DECLARE
    row RECORD;
    cash_balance NUMERIC(20, 8);
    coin_asset TEXT;
    coin_amount NUMERIC(24, 8);
    usd_amount NUMERIC(20, 8);
BEGIN
    FOR row IN
        SELECT d.id, d.user_id, d.asset_code, d.pay_currency, d.amount, d.usd_credited,
               d.actually_paid, d.pay_amount
          FROM deposits d
         WHERE d.status = 'confirmed'
           AND d.credited_at IS NOT NULL
           AND COALESCE(d.coin_credited, 0) = 0
           AND COALESCE(d.actually_paid, d.pay_amount, 0) > 0
           AND d.asset_code IS NOT NULL
           AND upper(d.asset_code) <> 'USD'
         ORDER BY d.id
    LOOP
        coin_asset := upper(COALESCE(NULLIF(row.pay_currency, ''), row.asset_code));
        coin_amount := COALESCE(row.actually_paid, row.pay_amount, 0);
        usd_amount := COALESCE(row.usd_credited, row.amount, 0);

        SELECT balance INTO cash_balance FROM users WHERE id = row.user_id FOR UPDATE;
        IF cash_balance IS NULL OR cash_balance + 0.000001 < usd_amount THEN
            -- Leave the row alone. The credit path sees `coin_credited = 0` and an operator
            -- can decide how to unwind a duplicate the player has already spent.
            CONTINUE;
        END IF;

        INSERT INTO user_coin_balances (user_id, asset_code, amount, fiat_amount, updated_at)
        VALUES (row.user_id, coin_asset, coin_amount, usd_amount, NOW())
        ON CONFLICT (user_id, asset_code) DO UPDATE
        SET amount = user_coin_balances.amount + EXCLUDED.amount,
            fiat_amount = COALESCE(user_coin_balances.fiat_amount, 0) + EXCLUDED.fiat_amount,
            updated_at = NOW();

        UPDATE users
           SET balance = GREATEST(0, balance - usd_amount)
         WHERE id = row.user_id;

        UPDATE deposits
           SET coin_credited = coin_amount,
               updated_at = NOW()
         WHERE id = row.id;
    END LOOP;
END $$;

COMMIT;
