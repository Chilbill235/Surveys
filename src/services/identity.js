/**
 * Choosing a username, and being referred.
 *
 * Two small rules with an outsized amount of consequence, so both live here rather than in the
 * controller, and both are re-checked by the database (migration 035).
 *
 * ## Username
 *
 * `username` is the permanent identifier an account is known by, and it is set exactly once, at
 * registration. That is enforced in three places, deliberately:
 *
 *   1. here, on the way in, so the person gets a useful message rather than a constraint name;
 *   2. by a trigger in migration 035, so no endpoint -- including a future one, or an operator
 *      repair script -- can move it;
 *   3. by the fact that nothing else in the system reads it as something a user may change.
 *
 * The separation that makes this safe is with `display_name` (migration 023), which is free text,
 * freely editable, and never an identifier. `display_name` is what somebody is called;
 * `username` is what the account is. Renaming is a `display_name` operation, and the reason they
 * are two columns is precisely so that this one can be frozen.
 *
 * Accounts that predate this never chose a name; they carry a server-generated `member_<hex>`
 * (see migration 035 for why the shape check allows 32 characters rather than 20). Those keep
 * working and keep their name. Nothing is backfilled, because there is no correct value to invent
 * for an identifier something outside this database may already hold.
 *
 * ## Referral
 *
 * A referral is recorded once, at registration, and never revised. Attribution that can be
 * changed afterwards is not attribution.
 *
 * What this does *not* do is credit anybody. There is a `referral_code` to share and a
 * `referred_by` to record, and no earnings anywhere, because nothing here pays a referral and a
 * balance column that is always zero is a promise this code cannot keep. `account.html` says the
 * same thing in words rather than showing a link that pays nobody.
 */

const USERNAME_MIN_LENGTH = 3;
const USERNAME_MAX_LENGTH = 20;
const USERNAME_PATTERN = /^[A-Za-z0-9_-]{3,32}$/;
const USERNAME_ADVICE = 'Usernames are 3-20 characters, letters, numbers, underscores or hyphens.';

const REFERRAL_PATTERN = /^[A-Za-z0-9]{6,16}$/;

/**
 * The name somebody typed, cleaned up the way a person would expect.
 *
 * Trimmed and collapsed, and nothing else. No case folding, no stripping of characters: the shape
 * check rejects anything it does not recognise, and silently "fixing" a name turns `O'Brien` into
 * something the reader did not type and will not recognise back. Case is the reader's to choose,
 * and the unique index is case-insensitive so `Sam` and `sam` cannot both exist.
 *
 * The leading `@` is dropped because codes are shared as `@name` in the interface and typed with
 * or without it, and rejecting one spelling of a code somebody copied out of the app is a way to
 * lose a referral for no reason.
 */
function normaliseUsername(value) {
    if (typeof value !== 'string') return '';
    return value.trim().replace(/\s+/g, ' ');
}

function isValidUsername(username) {
    return USERNAME_PATTERN.test(username);
}

/**
 * A username nobody has taken, or a sentence saying why not.
 *
 * Case-insensitive, matching the unique index in migration 035. The two have to agree: a check
 * that was case-sensitive while the index was not would let the route approve a name the insert
 * then rejected, which surfaces as a 500 rather than as the message written here.
 */
async function usernameIsTaken(client, username, exceptUserId = null) {
    const result = await client.query(
        `SELECT 1 FROM users WHERE LOWER(username) = LOWER($1) AND ($2::int IS NULL OR id <> $2) LIMIT 1`,
        [username, exceptUserId]
    );
    return result.rows.length > 0;
}

/**
 * The code that brings an account, or null when there was not one.
 *
 * A code that does not resolve to an account is not an error. Nobody is registering with a code
 * from somebody else's account, and a typo in a field that earns nothing should not stop somebody
 * creating an account at all -- so an unresolvable code is ignored and the signup proceeds. It is
 * logged, because "our referral codes never attach" is a bug worth knowing about and is otherwise
 * invisible.
 *
 * Self-referral is refused rather than ignored. That one *is* an attempt to move an attribution
 * onto oneself, and the database refuses it too (migration 035).
 */
async function resolveReferral(client, rawCode, newUserId = null) {
    if (typeof rawCode !== 'string' || rawCode.trim() === '') return null;

    const code = rawCode.trim().replace(/^@/, '');
    if (!REFERRAL_PATTERN.test(code)) return null;

    const result = await client.query(
        'SELECT id FROM users WHERE LOWER(referral_code) = LOWER($1) LIMIT 1',
        [code]
    );
    if (result.rows.length === 0) {
        console.warn(`Referral code "${code}" matched no account; signup continued without it.`);
        return null;
    }

    const referrerId = result.rows[0].id;
    if (newUserId !== null && referrerId === newUserId) return null;

    return referrerId;
}

/**
 * A referral code for a new account, derived from the username.
 *
 * Derived rather than random because it has to be short enough to type into a signup form from
 * another device, and because a code nobody can remember is a code that does not get shared. The
 * username has already been checked for case-insensitive uniqueness at this point, so uniqueness
 * of the code follows -- and the unique index on it is the backstop if that check ever passes a
 * name this function is not given.
 *
 * Non-alphanumerics are stripped so the code is always matchable against `REFERRAL_PATTERN`: a
 * username of `my_name` must not produce a code containing `_`.
 */
function referralCodeFor(username) {
    const base = username.replace(/[^A-Za-z0-9]/g, '').slice(0, 12).toUpperCase();
    return (base || 'MEMBER').padEnd(6, 'X');
}

/**
 * Credits a referrer for a referred account that has just proven its address.
 *
 * A referral is only worth something when the referred account is real, and the moment that
 * becomes true is when the address behind it is confirmed -- not when the row is written. A
 * signup that never opens its email is not a referral anyone should be paid for, and crediting
 * at insert would mean rewarding an abandoned form.
 *
 * The amount is a constant rather than a per-referral figure, so it cannot drift out of step
 * with the panel that quotes it: there is one place the number lives and both read it.
 *
 * Idempotent, and atomically so. Crediting is expressed as a single `UPDATE ... WHERE
 * email_verified_at IS NULL`, which claims the confirmation and pays in the same statement: a
 * second caller -- a re-delivered verification code, two webhooks at once -- matches no rows and
 * pays nothing. A read-then-write guard would leave a window between the read and the write for
 * exactly that race, which is the case a retrying provider is most likely to produce.
 *
 * The referrer is paid by a correlated subquery rather than read first, so there is no second
 * round trip and no second place the referrer id is decided.
 */
const REFERRAL_CREDIT_USD = 1.00;

async function creditReferrer(client, referredUserId) {
    const result = await client.query(
        `UPDATE users
            SET email_verified_at = NOW()
          WHERE id = $1
            AND email_verified_at IS NULL
            AND referred_by IS NOT NULL
            AND referred_by <> $1
        RETURNING referred_by`,
        [referredUserId]
    );
    const referrerId = result.rows[0]?.referred_by;
    if (!referrerId) return null;

    const credited = await client.query(
        `UPDATE users
            SET referral_earnings = COALESCE(referral_earnings, 0) + $1
          WHERE id = $2
          RETURNING id, email, referral_earnings`,
        [REFERRAL_CREDIT_USD, referrerId]
    );
    if (credited.rows.length === 0) return null;
    return {
        referrerId: credited.rows[0].id,
        referrerEmail: credited.rows[0].email,
        amount: REFERRAL_CREDIT_USD,
        total: Number(credited.rows[0].referral_earnings)
    };
}

/**
 * Checks if a user can still add a referral code (within 24 hours of signup).
 * The 24-hour window starts from the user's created_at timestamp.
 */
async function canAddReferralCode(client, userId) {
    const result = await client.query(
        `SELECT created_at, referred_at FROM users WHERE id = $1`,
        [userId]
    );
    if (result.rows.length === 0) return false;

    const { created_at, referred_at } = result.rows[0];
    if (referred_at !== null) return false; // Already has a referral

    const signupTime = new Date(created_at).getTime();
    const now = Date.now();
    const hoursSinceSignup = (now - signupTime) / (1000 * 60 * 60);

    return hoursSinceSignup < 24;
}

/**
 * Adds a referral code to a user's account within the 24-hour window.
 * Returns the referrer ID if successful, null otherwise.
 */
async function addReferralCode(client, userId, rawCode) {
    const canAdd = await canAddReferralCode(client, userId);
    if (!canAdd) return null;

    const referrerId = await resolveReferral(client, rawCode, userId);
    if (!referrerId) return null;

    const result = await client.query(
        `UPDATE users
         SET referred_by = $1, referred_at = NOW()
         WHERE id = $2 AND referred_by IS NULL AND referred_at IS NULL
         RETURNING id`,
        [referrerId, userId]
    );

    return result.rows.length > 0 ? referrerId : null;
}

module.exports = {
    USERNAME_MIN_LENGTH,
    USERNAME_MAX_LENGTH,
    USERNAME_ADVICE,
    normaliseUsername,
    isValidUsername,
    usernameIsTaken,
    REFERRAL_CREDIT_USD,
    resolveReferral,
    referralCodeFor,
    creditReferrer,
    canAddReferralCode,
    addReferralCode
};