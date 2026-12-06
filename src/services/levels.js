const pool = require('../config/db');

/**
 * Casino progression is wager-based.
 *
 * XP still exists as an audit trail for non-casino activity, but it no longer decides a
 * level. Every settled game writes one WAGER XP per dollar wagered; `users.total_wagered`
 * is the authoritative lifetime figure used for the VIP curve.
 */
const XP_SOURCES = {
    DEPOSIT: 'deposit',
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
    [XP_SOURCES.DEPOSIT]: 100,
    [XP_SOURCES.REFERRAL_SIGNUP]: 500,
    [XP_SOURCES.REFERRAL_EARNING]: 0.1,
    [XP_SOURCES.TIP_SENT]: 10,
    [XP_SOURCES.TIP_RECEIVED]: 5,
    [XP_SOURCES.DAILY_LOGIN]: 50,
    [XP_SOURCES.LEVEL_UP_BONUS]: 10,
    [XP_SOURCES.PROMO_CODE]: 100,
    [XP_SOURCES.WAGER]: 1
};

const MAX_LEVEL = 100;
const LEVELS_PER_TIER = 10;
const MAX_WAGERED = 10_000_000;
const CURVE_EXPONENT = 3.2;

// Tiers are ten consecutive groups of ten levels. A tier starts at its first level.
const TIER_DEFINITIONS = [
    { name: 'Rookie', emoji: '🛡️', color: '#9ca3af' },
    { name: 'Scout', emoji: '🧭', color: '#22d3ee' },
    { name: 'Ranger', emoji: '🏹', color: '#34d399' },
    { name: 'Outlaw', emoji: '🤠', color: '#fbbf24' },
    { name: 'Raider', emoji: '⚔️', color: '#fb923c' },
    { name: 'Marauder', emoji: '🗡️', color: '#f87171' },
    { name: 'Captain', emoji: '⚓', color: '#60a5fa' },
    { name: 'Warlord', emoji: '🔥', color: '#f43f5e' },
    { name: 'Overlord', emoji: '👑', color: '#c084fc' },
    { name: 'Legend', emoji: '🏆', color: '#fde047' }
];

// Kept as one generated list so every old caller that reads `TIER_CONFIG` keeps working.
const TIER_CONFIG = TIER_DEFINITIONS.map((tier, index) => {
    const minLevel = index * LEVELS_PER_TIER + 1;
    const maxLevel = minLevel + LEVELS_PER_TIER - 1;
    return {
        ...tier,
        minLevel,
        maxLevel,
        rewardsShare: getRewardsShare(minLevel),
        dailyReload: getDailyReload(minLevel),
        levelReward: getLevelReward(minLevel),
        // Compatibility name used by older rakeback callers. This is a percentage, not a
        // historical "tier multiplier": 10% at Rookie through 30% at Legend.
        rakebackMultiplier: getRewardsShare(minLevel)
    };
});

function clampLevel(level) {
    const parsed = Number(level);
    if (!Number.isFinite(parsed)) return 1;
    return Math.min(MAX_LEVEL, Math.max(1, Math.floor(parsed)));
}

function roundMoney(value) {
    return Math.round((Number(value) || 0) * 100) / 100;
}

/** Exact wager threshold for a level. Mirrors the SQL in migration 060. */
function getWageredForLevel(level) {
    const lvl = clampLevel(level);
    if (lvl <= 1) return 0;
    if (lvl >= MAX_LEVEL) return MAX_WAGERED;
    const curved = Math.round(MAX_WAGERED * Math.pow((lvl - 1) / (MAX_LEVEL - 1), CURVE_EXPONENT));
    return Math.max(lvl - 1, curved);
}

/** The inverse of `getWageredForLevel`. */
function getLevelForWagered(wagered) {
    const total = Math.max(0, Number(wagered) || 0);
    if (total >= MAX_WAGERED) return MAX_LEVEL;
    let level = 1;
    for (let lvl = 2; lvl <= MAX_LEVEL; lvl += 1) {
        if (total >= getWageredForLevel(lvl)) level = lvl;
        else break;
    }
    return level;
}

/** Compatibility: old callers passed XP; one XP is one dollar wagered. */
function getXpForLevel(level) {
    return getWageredForLevel(level);
}

function getLevelForXp(xp) {
    return getLevelForWagered(xp);
}

function tierIndexForLevel(level) {
    return Math.min(TIER_CONFIG.length - 1, Math.floor((clampLevel(level) - 1) / LEVELS_PER_TIER));
}

function getTierForLevel(level) {
    return TIER_CONFIG[tierIndexForLevel(level)].name;
}

function getTierConfig(tierName) {
    return TIER_CONFIG.find((tier) => tier.name === tierName) || TIER_CONFIG[0];
}

function getRewardsShare(level) {
    const lvl = clampLevel(level);
    return Math.round((10 + 20 * ((lvl - 1) / (MAX_LEVEL - 1))) * 10) / 10;
}

function getDailyReload(level) {
    const lvl = clampLevel(level);
    if (lvl <= 1) return 0;
    return roundMoney(61.5 * ((lvl - 1) / (MAX_LEVEL - 1)));
}

function getLevelReward(level) {
    const lvl = clampLevel(level);
    return roundMoney(1 + 599 * ((lvl - 1) / (MAX_LEVEL - 1)));
}

/**
 * The reward table at one level, in the shape the API and the Level Benefits UI use.
 */
function getLevelBenefits(level) {
    const lvl = clampLevel(level);
    return {
        level: lvl,
        tier: getTierForLevel(lvl),
        rewardsShare: getRewardsShare(lvl),
        dailyReload: getDailyReload(lvl),
        levelReward: getLevelReward(lvl)
    };
}

// Schema setup is one-time and never alters the users table inside a claim transaction.
// Migrations own constraints; this only repairs a database that predates the columns.
let tablesReady = false;
let tablesPromise = null;

function ensureTables() {
    if (tablesReady) return Promise.resolve();
    if (!tablesPromise) {
        tablesPromise = (async () => {
            await pool.query(`
                ALTER TABLE users
                    ADD COLUMN IF NOT EXISTS level INTEGER NOT NULL DEFAULT 1;
                ALTER TABLE users
                    ADD COLUMN IF NOT EXISTS xp BIGINT NOT NULL DEFAULT 0;
                ALTER TABLE users
                    ADD COLUMN IF NOT EXISTS lifetime_xp BIGINT NOT NULL DEFAULT 0;
                ALTER TABLE users
                    ADD COLUMN IF NOT EXISTS total_wagered NUMERIC(16, 2) NOT NULL DEFAULT 0;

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
                    level INTEGER PRIMARY KEY CHECK (level >= 1 AND level <= 100),
                    xp_required BIGINT NOT NULL CHECK (xp_required >= 0),
                    tier VARCHAR(32) NOT NULL,
                    tier_min_level INTEGER NOT NULL,
                    tier_max_level INTEGER NOT NULL
                );
            `);

            const count = await pool.query('SELECT COUNT(*) FROM level_thresholds');
            if (Number(count.rows[0].count) < MAX_LEVEL) {
                await pool.query('DELETE FROM level_thresholds');
                const values = [];
                for (let level = 1; level <= MAX_LEVEL; level += 1) {
                    const tier = TIER_CONFIG[tierIndexForLevel(level)];
                    values.push(`(${level}, ${getWageredForLevel(level)}, '${tier.name}', ${tier.minLevel}, ${tier.maxLevel})`);
                }
                await pool.query(`
                    INSERT INTO level_thresholds (level, xp_required, tier, tier_min_level, tier_max_level)
                    VALUES ${values.join(',\n')}
                `);
            }

            tablesReady = true;
        })().finally(() => {
            tablesPromise = null;
        });
    }
    return tablesPromise;
}

/**
 * Records XP and, for wager rows, lifetime wagering.
 *
 * The stored level is derived from `total_wagered`, never from spend on deposits or any
 * other XP source. A level-up bonus in XP cannot move a player up a VIP level.
 */
async function awardXp(userId, source, amount, sourceId = null, description = null, client = null, wageredAmount = null) {
    const numericAmount = Number(amount) || 0;
    const exactWager = Number(wageredAmount);
    const hasExactWager = source === XP_SOURCES.WAGER && Number.isFinite(exactWager) && exactWager > 0;
    if (numericAmount <= 0 && !hasExactWager) {
        return { success: false, reason: 'amount must be positive' };
    }

    const useClient = client || await pool.connect();
    const shouldRelease = !client;

    try {
        if (!client) await useClient.query('BEGIN');

        const userRes = await useClient.query(
            'SELECT id, level, xp, lifetime_xp, total_wagered FROM users WHERE id = $1 FOR UPDATE',
            [userId]
        );
        if (userRes.rows.length === 0) throw new Error('User not found');

        const user = userRes.rows[0];
        const oldLevel = clampLevel(user.level);
        const oldXp = Number(user.xp);
        const oldWagered = Number(user.total_wagered || 0);

        if (sourceId !== null && sourceId !== undefined) {
            const existing = await useClient.query(
                `SELECT id FROM xp_transactions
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
                    oldWagered,
                    totalWagered: oldWagered,
                    leveledUp: false,
                    levelsGained: 0,
                    tier: getTierForLevel(oldLevel),
                    tierConfig: getTierConfig(getTierForLevel(oldLevel)),
                    levelUpBonus: 0
                };
            }
        }

        const wagerDelta = source === XP_SOURCES.WAGER
            ? (hasExactWager ? roundMoney(exactWager) : numericAmount)
            : 0;
        const totalWagered = roundMoney(oldWagered + wagerDelta);
        const newXp = oldXp + numericAmount;
        const newLifetimeXp = Number(user.lifetime_xp) + numericAmount;
        const newLevel = wagerDelta > 0 ? getLevelForWagered(totalWagered) : oldLevel;

        await useClient.query(
            `UPDATE users
                SET xp = $1, lifetime_xp = $2, level = $3, total_wagered = $4
              WHERE id = $5`,
            [newXp, newLifetimeXp, newLevel, totalWagered, userId]
        );

        await useClient.query(
            `INSERT INTO xp_transactions (user_id, amount, source, source_id, description)
             VALUES ($1, $2, $3, $4, $5)`,
            [userId, Math.max(0, Math.floor(numericAmount)), source, sourceId, description || `${source} reward`]
        );

        if (!client) await useClient.query('COMMIT');

        return {
            success: true,
            oldLevel,
            newLevel,
            oldXp,
            newXp,
            oldWagered,
            totalWagered,
            leveledUp: newLevel > oldLevel,
            levelsGained: Math.max(0, newLevel - oldLevel),
            tier: getTierForLevel(newLevel),
            tierConfig: getTierConfig(getTierForLevel(newLevel)),
            levelUpBonus: 0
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
        'SELECT id, level, xp, lifetime_xp, total_wagered FROM users WHERE id = $1',
        [userId]
    );
    if (res.rows.length === 0) return null;

    const user = res.rows[0];
    const totalWagered = roundMoney(user.total_wagered);
    const level = getLevelForWagered(totalWagered);
    const tier = getTierForLevel(level);
    const tierConfig = getTierConfig(tier);
    const currentLevelWagered = getWageredForLevel(level);
    const nextLevelWagered = getWageredForLevel(Math.min(MAX_LEVEL, level + 1));
    const wageredInLevel = Math.max(0, totalWagered - currentLevelWagered);
    const progressMax = Math.max(0, nextLevelWagered - currentLevelWagered);
    const progressPercent = level >= MAX_LEVEL || progressMax <= 0
        ? 100
        : Math.min(99.99, Math.round((wageredInLevel / progressMax) * 10000) / 100);

    const currentTierIndex = tierIndexForLevel(level);
    const nextTierRaw = currentTierIndex < TIER_CONFIG.length - 1
        ? TIER_CONFIG[currentTierIndex + 1]
        : null;
    const nextTier = nextTierRaw
        ? {
            ...nextTierRaw,
            levelsAway: Math.max(0, nextTierRaw.minLevel - level),
            wageredRequired: getWageredForLevel(nextTierRaw.minLevel),
            wageredAway: Math.max(0, getWageredForLevel(nextTierRaw.minLevel) - totalWagered)
        }
        : null;

    const benefits = getLevelBenefits(level);
    return {
        userId,
        level,
        maxLevel: MAX_LEVEL,
        // Compatibility aliases. The UI now labels these as dollars wagered.
        xp: totalWagered,
        lifetimeXp: totalWagered,
        totalWagered,
        currentLevelXp: currentLevelWagered,
        nextLevelXp: nextLevelWagered,
        progressXp: wageredInLevel,
        progressMax,
        progressPercent,
        xpToNextLevel: level >= MAX_LEVEL ? 0 : Math.max(0, nextLevelWagered - totalWagered),
        wageredInLevel,
        wageredForLevel: currentLevelWagered,
        nextLevelWagered,
        wageredToNextLevel: level >= MAX_LEVEL ? 0 : Math.max(0, nextLevelWagered - totalWagered),
        tier,
        tierConfig: {
            ...tierConfig,
            ...benefits
        },
        rewardsShare: benefits.rewardsShare,
        dailyReload: benefits.dailyReload,
        levelReward: benefits.levelReward,
        levelsInTier: LEVELS_PER_TIER,
        levelInTier: ((level - 1) % LEVELS_PER_TIER) + 1,
        isMaxLevel: level >= MAX_LEVEL,
        nextTier,
        benefits,
        earnGuide: [
            { key: XP_SOURCES.WAGER, label: 'Wager in any game', amount: 1, unit: 'per $1 wagered' }
        ]
    };
}

/**
 * Every tier and every level inside it, with the real thresholds and benefits.
 *
 * The Rewards page must not carry a second copy of the VIP table: this is the one
 * server-side source it renders, so a curve change moves the cards, the tier strip and
 * the level-detail stepper together.
 */
function getVipTiers() {
    return TIER_CONFIG.map((tier) => ({
        name: tier.name,
        emoji: tier.emoji,
        color: tier.color,
        minLevel: tier.minLevel,
        maxLevel: tier.maxLevel,
        minWagered: getWageredForLevel(tier.minLevel),
        maxWagered: getWageredForLevel(tier.maxLevel),
        rewardsShare: getRewardsShare(tier.minLevel),
        dailyReload: getDailyReload(tier.minLevel),
        levelReward: getLevelReward(tier.minLevel),
        levels: Array.from({ length: LEVELS_PER_TIER }, (_, index) => {
            const level = tier.minLevel + index;
            const benefits = getLevelBenefits(level);
            return {
                ...benefits,
                wagered: getWageredForLevel(level)
            };
        })
    }));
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

// Rakeback is a share of the house edge, paid at the player's current VIP Rewards Share.
// The historical tier multiplier is gone: 10% at level 1 through 30% at level 100.
async function calculateRakeback(userId, rewardType, wageredVolume) {
    const userInfo = await getUserLevelInfo(userId);
    if (!userInfo) return 0;
    const volume = Math.max(0, Number(wageredVolume) || 0);
    const share = Math.max(0, Number(userInfo.rewardsShare) || 0) / 100;
    const houseEdge = 0.01;
    return Math.floor(volume * houseEdge * share * 100) / 100;
}

module.exports = {
    XP_SOURCES,
    XP_AMOUNTS,
    TIER_CONFIG,
    MAX_LEVEL,
    MAX_WAGERED,
    LEVELS_PER_TIER,
    getWageredForLevel,
    getLevelForWagered,
    getXpForLevel,
    getLevelForXp,
    getTierForLevel,
    getTierConfig,
    tierIndexForLevel,
    getRewardsShare,
    getDailyReload,
    getLevelReward,
    getLevelBenefits,
    getVipTiers,
    awardXp,
    getUserLevelInfo,
    getXpHistory,
    calculateDepositXp,
    calculateRakeback,
    ensureTables
};
