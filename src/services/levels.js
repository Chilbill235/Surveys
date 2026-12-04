const pool = require('../config/db');

const XP_SOURCES = {
    DEPOSIT: 'deposit',
    OFFER_COMPLETION: 'offer_completion',
    SURVEY_COMPLETION: 'survey_completion',
    REFERRAL_SIGNUP: 'referral_signup',
    REFERRAL_EARNING: 'referral_earning',
    TIP_SENT: 'tip_sent',
    TIP_RECEIVED: 'tip_received',
    DAILY_LOGIN: 'daily_login',
    LEVEL_UP_BONUS: 'level_up_bonus',
    PROMO_CODE: 'promo_code',
    WAGER: 'wager'
};

const XP_AMOUNTS = {
    // Base XP per $1 deposited
    [XP_SOURCES.DEPOSIT]: 100,
    // Per offer completed (varies by offer payout)
    [XP_SOURCES.OFFER_COMPLETION]: 50,
    // Per survey completed
    [XP_SOURCES.SURVEY_COMPLETION]: 25,
    // When someone signs up with your referral code
    [XP_SOURCES.REFERRAL_SIGNUP]: 500,
    // When your referral earns (10% of their XP)
    [XP_SOURCES.REFERRAL_EARNING]: 0.1,
    // Sending a tip
    [XP_SOURCES.TIP_SENT]: 10,
    // Receiving a tip
    [XP_SOURCES.TIP_RECEIVED]: 5,
    // Daily login bonus
    [XP_SOURCES.DAILY_LOGIN]: 50,
    // Bonus XP when leveling up (level * 10)
    [XP_SOURCES.LEVEL_UP_BONUS]: 10,
    // Promo code redemption
    [XP_SOURCES.PROMO_CODE]: 100,
    // Wagering (for rakeback calculation) - 1 XP per $1 wagered
    [XP_SOURCES.WAGER]: 1
};

// 10 gambling-themed tiers, 5 levels each = max level 50.
// A tier is reached when you hit its first level (1, 6, 11, ... 46).
const TIER_CONFIG = [
    { name: 'Coin Flipper', minLevel: 1, maxLevel: 5, emoji: '🪙', color: '#e8e8e8', rakebackMultiplier: 1.0 },
    { name: 'Card Sharp', minLevel: 6, maxLevel: 10, emoji: '🃏', color: '#d4af37', rakebackMultiplier: 1.1 },
    { name: 'Dice Roller', minLevel: 11, maxLevel: 15, emoji: '🎲', color: '#ffd700', rakebackMultiplier: 1.2 },
    { name: 'Poker Face', minLevel: 16, maxLevel: 20, emoji: '🃏', color: '#ffd700', rakebackMultiplier: 1.3 },
    { name: 'Slot Puller', minLevel: 21, maxLevel: 25, emoji: '🎰', color: '#ff6b6b', rakebackMultiplier: 1.4 },
    { name: 'Wheel Spinner', minLevel: 26, maxLevel: 30, emoji: '🎯', color: '#ff6b6b', rakebackMultiplier: 1.5 },
    { name: 'Blackjack', minLevel: 31, maxLevel: 35, emoji: '🂡', color: '#ff4757', rakebackMultiplier: 1.6 },
    { name: 'High Roller', minLevel: 36, maxLevel: 40, emoji: '💎', color: '#ff4757', rakebackMultiplier: 1.8 },
    { name: 'VIP Whale', minLevel: 41, maxLevel: 45, emoji: '👑', color: '#c3cfe2', rakebackMultiplier: 2.0 },
    { name: 'Casino King', minLevel: 46, maxLevel: 50, emoji: '🏆', color: '#c3cfe2', rakebackMultiplier: 2.5 }
];

const MAX_LEVEL = 50;
const LEVELS_PER_TIER = 5;

// What actually moves the bar, in the order a new account is most likely to do it. This is
// sent to the account page so the "ways to earn XP" list and the XP amounts come from the
// same constants `awardXp` uses, rather than a second copy in the client that can drift.
const XP_EARN_GUIDE = [
    { key: XP_SOURCES.DEPOSIT, label: 'Deposit', icon: '💳', amount: XP_AMOUNTS[XP_SOURCES.DEPOSIT], unit: 'per $1 deposited' },
    { key: XP_SOURCES.OFFER_COMPLETION, label: 'Complete an offer', icon: '🎯', amount: XP_AMOUNTS[XP_SOURCES.OFFER_COMPLETION], unit: 'plus 10 XP per $1 of payout' },
    { key: XP_SOURCES.DAILY_LOGIN, label: 'Log in daily', icon: '📅', amount: XP_AMOUNTS[XP_SOURCES.DAILY_LOGIN], unit: 'once a day' },
    { key: XP_SOURCES.WAGER, label: 'Wager', icon: '🎲', amount: XP_AMOUNTS[XP_SOURCES.WAGER], unit: 'per $1 wagered' },
    { key: XP_SOURCES.SURVEY_COMPLETION, label: 'Complete a survey', icon: '📝', amount: XP_AMOUNTS[XP_SOURCES.SURVEY_COMPLETION], unit: 'per survey' },
    { key: XP_SOURCES.PROMO_CODE, label: 'Redeem a promo code', icon: '🎟️', amount: XP_AMOUNTS[XP_SOURCES.PROMO_CODE], unit: 'per code' },
    { key: XP_SOURCES.REFERRAL_SIGNUP, label: 'Refer a friend', icon: '🤝', amount: XP_AMOUNTS[XP_SOURCES.REFERRAL_SIGNUP], unit: 'when they sign up' },
    { key: XP_SOURCES.REFERRAL_EARNING, label: 'Referral activity', icon: '📈', amount: null, unit: '10% of the XP your referrals earn' }
];

function tierIndexForLevel(level) {
    return Math.min(TIER_CONFIG.length - 1, Math.max(0, Math.floor((level - 1) / LEVELS_PER_TIER)));
}

function getTierForLevel(level) {
    return TIER_CONFIG[tierIndexForLevel(level)].name;
}

function getTierConfig(tierName) {
    return TIER_CONFIG.find((t) => t.name === tierName) || TIER_CONFIG[0];
}

// Schema setup is deliberately one-time. `ensureTables` used to run `ALTER TABLE users`
// on every level read. That is expensive on its own, but inside a claim it is a deadlock:
// the claim transaction holds a `FOR UPDATE` row lock on `users`, and the ALTER on another
// connection waits for an ACCESS EXCLUSIVE table lock that the transaction will not release
// until the ALTER finishes. The request then hangs or fails with a deadlock error.
let tablesReady = false;
let tablesPromise = null;

async function ensureTables() {
    if (tablesReady) return;
    if (!tablesPromise) {
        tablesPromise = (async () => {
            await pool.query(`
                ALTER TABLE users
                    ADD COLUMN IF NOT EXISTS level INTEGER NOT NULL DEFAULT 1 CHECK (level >= 1 AND level <= 50);
                ALTER TABLE users
                    ADD COLUMN IF NOT EXISTS xp BIGINT NOT NULL DEFAULT 0 CHECK (xp >= 0);
                ALTER TABLE users
                    ADD COLUMN IF NOT EXISTS lifetime_xp BIGINT NOT NULL DEFAULT 0 CHECK (lifetime_xp >= 0);

                CREATE TABLE IF NOT EXISTS xp_transactions (
                    id BIGSERIAL PRIMARY KEY,
                    user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
                    amount BIGINT NOT NULL,
                    source VARCHAR(32) NOT NULL,
                    source_id TEXT,
                    description TEXT,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                );
                CREATE INDEX IF NOT EXISTS xp_transactions_user_created_idx
                    ON xp_transactions (user_id, created_at DESC);
                CREATE INDEX IF NOT EXISTS xp_transactions_source_idx
                    ON xp_transactions (source);

                CREATE TABLE IF NOT EXISTS level_thresholds (
                    level INTEGER PRIMARY KEY CHECK (level >= 1 AND level <= 50),
                    xp_required BIGINT NOT NULL CHECK (xp_required >= 0),
                    tier VARCHAR(32) NOT NULL,
                    tier_min_level INTEGER NOT NULL,
                    tier_max_level INTEGER NOT NULL
                );
            `);

            // Ensure level_thresholds is populated
            const count = await pool.query('SELECT COUNT(*) FROM level_thresholds');
            if (Number(count.rows[0].count) === 0) {
                const values = [];
                for (let level = 1; level <= MAX_LEVEL; level += 1) {
                    const tier = TIER_CONFIG[tierIndexForLevel(level)];
                    values.push(`(${level}, ${(level - 1) * 1000}, '${tier.name}', ${tier.minLevel}, ${tier.maxLevel})`);
                }
                await pool.query(`
                    INSERT INTO level_thresholds (level, xp_required, tier, tier_min_level, tier_max_level)
                    VALUES ${values.join(',\n')}
                    ON CONFLICT (level) DO NOTHING;
                `);
            }

            tablesReady = true;
        })().finally(() => {
            // Cleared on failure so a later call can retry; on success `tablesReady` short-
            // circuits before this promise is consulted again.
            tablesPromise = null;
        });
    }
    await tablesPromise;
}

function getXpForLevel(level) {
    return (level - 1) * 1000;
}

function getLevelForXp(xp) {
    return Math.min(MAX_LEVEL, Math.max(1, Math.floor(xp / 1000) + 1));
}

async function awardXp(userId, source, amount, sourceId = null, description = null, client = null) {
    if (amount <= 0) return { success: false, reason: 'amount must be positive' };

    const useClient = client || await pool.connect();
    let shouldRelease = !client;

    try {
        if (!client) await useClient.query('BEGIN');

        // Get current user state
        const userRes = await useClient.query(
            'SELECT id, level, xp, lifetime_xp FROM users WHERE id = $1 FOR UPDATE',
            [userId]
        );
        if (userRes.rows.length === 0) {
            throw new Error('User not found');
        }

        const user = userRes.rows[0];
        const oldLevel = user.level;
        const oldXp = Number(user.xp);

        // Idempotency: a retried postback must not award the same XP twice. When a source_id
        // is supplied, an existing xp_transactions row for this (user, source, source_id)
        // means this credit was already applied, so return the current state without mutating.
        if (sourceId !== null && sourceId !== undefined) {
            const existing = await useClient.query(
                `SELECT id, amount FROM xp_transactions
                 WHERE user_id = $1 AND source = $2 AND source_id = $3
                 ORDER BY created_at DESC LIMIT 1`,
                [userId, source, sourceId]
            );
            if (existing.rows.length > 0) {
                if (!client) await useClient.query('COMMIT');
                return {
                    success: true,
                    alreadyAwarded: true,
                    oldLevel,
                    newLevel: oldLevel,
                    oldXp,
                    newXp: oldXp,
                    lifetimeXp: Number(user.lifetime_xp),
                    leveledUp: false,
                    levelsGained: 0,
                    tier: getTierForLevel(oldLevel),
                    tierConfig: getTierConfig(getTierForLevel(oldLevel)),
                    levelUpBonus: 0
                };
            }
        }

        const newLifetimeXp = Number(user.lifetime_xp) + amount;
        const newXp = oldXp + amount;
        const newLevel = getLevelForXp(newXp);

        // Update user
        await useClient.query(
            'UPDATE users SET xp = $1, lifetime_xp = $2, level = $3 WHERE id = $4',
            [newXp, newLifetimeXp, newLevel, userId]
        );

        // Log XP transaction
        await useClient.query(
            `INSERT INTO xp_transactions (user_id, amount, source, source_id, description)
             VALUES ($1, $2, $3, $4, $5)`,
            [userId, amount, source, sourceId, description || `${source} reward`]
        );

        // Check for level up
        const leveledUp = newLevel > oldLevel;
        let levelUpBonus = 0;

        if (leveledUp) {
            // Award bonus XP for each level gained (level * 10 per level reached).
            const levelsGained = newLevel - oldLevel;
            for (let lvl = oldLevel + 1; lvl <= newLevel; lvl += 1) {
                levelUpBonus += lvl * 10;
            }

            if (levelUpBonus > 0) {
                const bonusXp = newXp + levelUpBonus;
                const bonusLevel = getLevelForXp(bonusXp);

                await useClient.query(
                    'UPDATE users SET xp = $1, lifetime_xp = lifetime_xp + $2, level = $3 WHERE id = $4',
                    [bonusXp, levelUpBonus, bonusLevel, userId]
                );

                await useClient.query(
                    `INSERT INTO xp_transactions (user_id, amount, source, source_id, description)
                     VALUES ($1, $2, $3, $4, $5)`,
                    [userId, levelUpBonus, XP_SOURCES.LEVEL_UP_BONUS, null, `Level up bonus (${oldLevel} -> ${bonusLevel})`]
                );
            }
        }

        if (!client) await useClient.query('COMMIT');

        const finalLevel = leveledUp ? getLevelForXp(newXp + levelUpBonus) : newLevel;

        return {
            success: true,
            oldLevel,
            newLevel: finalLevel,
            oldXp,
            newXp: newXp + levelUpBonus,
            lifetimeXp: newLifetimeXp + levelUpBonus,
            leveledUp,
            levelsGained: leveledUp ? (finalLevel - oldLevel) : 0,
            tier: getTierForLevel(finalLevel),
            tierConfig: getTierConfig(getTierForLevel(finalLevel)),
            levelUpBonus
        };
    } catch (error) {
        if (!client) {
            try { await useClient.query('ROLLBACK'); } catch {}
        }
        throw error;
    } finally {
        if (shouldRelease) useClient.release();
    }
}

async function getUserLevelInfo(userId) {
    await ensureTables();
    const res = await pool.query(
        'SELECT id, level, xp, lifetime_xp FROM users WHERE id = $1',
        [userId]
    );
    if (res.rows.length === 0) return null;

    const user = res.rows[0];
    const xp = Number(user.xp);
    // The level is derived from XP, not trusted from the stored column, so a stored `level`
    // that drifted out of sync with `xp` can never produce broken progress math. `awardXp`
    // keeps the stored column in step on every credit, but this is the authoritative read.
    const level = getLevelForXp(xp);
    const lifetimeXp = Number(user.lifetime_xp);
    const tier = getTierForLevel(level);
    const tierConfig = getTierConfig(tier);
    const currentLevelXp = getXpForLevel(level);
    const nextLevelXp = getXpForLevel(level + 1);
    const progressXp = xp - currentLevelXp;
    const progressMax = nextLevelXp - currentLevelXp;
    const progressPercent = level >= MAX_LEVEL ? 100 : Math.round((progressXp / progressMax) * 100);

    // The next tier is where the rakeback multiplier and the card colour change, so the
    // account page can say what the bar is actually earning towards, not just the next number.
    const currentTierIndex = tierIndexForLevel(level);
    const nextTierRaw = currentTierIndex < TIER_CONFIG.length - 1
        ? TIER_CONFIG[currentTierIndex + 1]
        : null;
    const nextTier = nextTierRaw
        ? {
            name: nextTierRaw.name,
            emoji: nextTierRaw.emoji,
            color: nextTierRaw.color,
            minLevel: nextTierRaw.minLevel,
            maxLevel: nextTierRaw.maxLevel,
            rakebackMultiplier: nextTierRaw.rakebackMultiplier,
            levelsAway: Math.max(0, nextTierRaw.minLevel - level),
            xpRequired: getXpForLevel(nextTierRaw.minLevel),
            xpAway: Math.max(0, getXpForLevel(nextTierRaw.minLevel) - xp)
        }
        : null;

    return {
        userId,
        level,
        xp,
        lifetimeXp,
        tier,
        tierConfig,
        currentLevelXp,
        nextLevelXp,
        progressXp,
        progressMax,
        progressPercent,
        xpToNextLevel: level >= MAX_LEVEL ? 0 : nextLevelXp - xp,
        levelsInTier: LEVELS_PER_TIER,
        levelInTier: ((level - 1) % LEVELS_PER_TIER) + 1,
        isMaxLevel: level >= MAX_LEVEL,
        nextTier,
        earnGuide: XP_EARN_GUIDE
    };
}

async function getXpHistory(userId, limit = 50) {
    const res = await pool.query(
        `SELECT amount, source, source_id, description, created_at
           FROM xp_transactions
          WHERE user_id = $1
          ORDER BY created_at DESC
          LIMIT $2`,
        [userId, limit]
    );
    return res.rows;
}

async function calculateDepositXp(usdAmount) {
    return Math.floor(usdAmount * XP_AMOUNTS[XP_SOURCES.DEPOSIT]);
}

async function calculateOfferXp(payoutUsd) {
    // Base XP + bonus based on payout
    return XP_AMOUNTS[XP_SOURCES.OFFER_COMPLETION] + Math.floor(payoutUsd * 10);
}

async function calculateSurveyXp() {
    return XP_AMOUNTS[XP_SOURCES.SURVEY_COMPLETION];
}

// REWARD_CONFIG used by rakeback calculations. Duplicated here (also in rewards.js) so
// levels.js can compute tier-weighted rakeback without importing rewards and creating a
// circular dependency (rewards.js imports from levels.js).
const REWARD_CONFIG = {
    daily_reload: { label: 'Daily Reload', cooldownMs: 24 * 3600 * 1000, baseAmount: 0.05 },
    level_rewards: { label: 'Level Rewards', cooldownMs: 0, rate: 0.01 },
    instant_rakeback: { label: 'Instant Rakeback', cooldownMs: 0, rate: 0.02 },
    daily_rakeback: { label: 'Daily Rakeback', cooldownMs: 24 * 3600 * 1000, rate: 0.015 },
    weekly_rakeback: { label: 'Weekly Rakeback', cooldownMs: 7 * 24 * 3600 * 1000, rate: 0.02 },
    monthly_rakeback: { label: 'Monthly Rakeback', cooldownMs: 30 * 24 * 3600 * 1000, rate: 0.025 }
};

// Rakeback calculation with tier multipliers
async function calculateRakeback(userId, rewardType, wageredVolume) {
    const userInfo = await getUserLevelInfo(userId);
    if (!userInfo) return 0;

    const tierConfig = userInfo.tierConfig;
    const baseRate = REWARD_CONFIG[rewardType]?.rate || 0;
    return Math.floor(wageredVolume * baseRate * tierConfig.rakebackMultiplier * 100) / 100;
}

module.exports = {
    XP_SOURCES,
    XP_AMOUNTS,
    TIER_CONFIG,
    REWARD_CONFIG,
    MAX_LEVEL,
    LEVELS_PER_TIER,
    getXpForLevel,
    getLevelForXp,
    getTierForLevel,
    getTierConfig,
    tierIndexForLevel,
    awardXp,
    getUserLevelInfo,
    getXpHistory,
    calculateDepositXp,
    calculateOfferXp,
    calculateSurveyXp,
    calculateRakeback,
    ensureTables
};
