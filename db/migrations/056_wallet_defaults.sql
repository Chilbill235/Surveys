-- Wallet defaults.
--
-- The wallet settings dialog has always shown "Default deposit coin", "Default withdrawal
-- coin" and "Default network" pickers, and a "Auto-copy address" switch, but nothing behind
-- them: no column to read, no column to write, and no code that looked at either control. The
-- controls were the appearance of a setting.
--
-- These are preferences rather than money, so they live on `users` beside the other wallet
-- preferences (`show_fiat_values`, `hide_empty_balances`, `sounds_enabled`) and are read and
-- written by the same endpoint. Null means "no default": the cashier keeps picking the first
-- funded coin, which is what it did before.

ALTER TABLE users
    ADD COLUMN IF NOT EXISTS default_deposit_coin TEXT,
    ADD COLUMN IF NOT EXISTS default_withdraw_coin TEXT,
    ADD COLUMN IF NOT EXISTS default_network TEXT,
    ADD COLUMN IF NOT EXISTS auto_copy_address BOOLEAN NOT NULL DEFAULT FALSE;
