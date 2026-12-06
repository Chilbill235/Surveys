const pool = require('../config/db');
const accountSettings = require('./accountSettings');
const levels = require('./levels');

/**
 * Public player cards.
 *
 * This is deliberately a separate service from `profile.loadProfile`: that one returns the
 * signed-in account's email, referral code and earnings, and none of those belong on a card
 * another player can open. The fields here are the ones already exposed by the weekly race
 * (name, level, wagering) plus the avatar and join date, and statistics are only included when
 * the player kept `privacyShowStats` enabled.
 *
 * A block in either direction hides the card. Returning 404 rather than "blocked" avoids
 * turning the endpoint into a way to discover that a particular account blocked you.
 */
async function getPlayerCard(viewerId, rawTargetId) {
    const targetId = Number(rawTargetId);
    if (!Number.isSafeInteger(targetId) || targetId <= 0) {
        return { ok: false, status: 400, error: 'Invalid player.' };
    }

    await accountSettings.ensureSettingsTables();

    const blocked = await pool.query(
        `SELECT 1
           FROM blocked_users
          WHERE (user_id = $1 AND blocked_user_id = $2)
             OR (user_id = $2 AND blocked_user_id = $1)
          LIMIT 1`,
        [targetId, viewerId]
    );
    if (blocked.rows.length > 0) {
        return { ok: false, status: 404, error: 'Player card not found.' };
    }

    const userRes = await pool.query(
        `SELECT id, username, display_name, avatar_data, created_at,
                total_wagered, privacy_show_stats, is_banned
           FROM users
          WHERE id = $1`,
        [targetId]
    );
    const user = userRes.rows[0];
    if (!user || user.is_banned === true) {
        return { ok: false, status: 404, error: 'Player card not found.' };
    }

    const levelInfo = await levels.getUserLevelInfo(targetId);
    if (!levelInfo) {
        return { ok: false, status: 404, error: 'Player card not found.' };
    }

    let stats = null;
    if (user.privacy_show_stats !== false) {
        const statsRes = await pool.query(
            `SELECT COUNT(*) AS total_bets,
                    MAX(CASE WHEN win THEN payout ELSE 0 END) AS highest_win
               FROM casino_bets
              WHERE user_id = $1`,
            [targetId]
        );
        const row = statsRes.rows[0] || {};
        const totalWagered = Math.max(0, Number(user.total_wagered) || 0);
        const rewardsShare = Math.max(0, Number(levelInfo.rewardsShare) || 0);
        stats = {
            totalBets: Number(row.total_bets) || 0,
            totalWagered,
            highestWin: Number(row.highest_win) || 0,
            rakeback: Math.round(totalWagered * 0.01 * (rewardsShare / 100) * 100) / 100
        };
    }

    return {
        ok: true,
        player: {
            id: Number(user.id),
            name: user.display_name || user.username || 'Player',
            avatarData: user.avatar_data || null,
            joinedAt: user.created_at instanceof Date ? user.created_at.toISOString() : user.created_at,
            level: Number(levelInfo.level) || 1,
            tier: levelInfo.tier || 'Rookie',
            levelInTier: Number(levelInfo.levelInTier) || 1,
            levelsInTier: Number(levelInfo.levelsInTier) || 10,
            rewardsShare: Number(levelInfo.rewardsShare) || 0,
            statsVisible: stats !== null,
            stats
        }
    };
}

module.exports = { getPlayerCard };
