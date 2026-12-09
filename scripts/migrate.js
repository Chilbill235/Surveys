require('dotenv').config();
const fs = require('fs/promises');
const path = require('path');
const pool = require('../src/config/db');

// A build can run migrations from several places at once (a Vercel build, a developer's
// machine, a manual `npm run migrate`). Without a lock, two runners see the same
// unapplied migration and both try to apply it, which deadlocks on DDL locks and can
// leave `schema_migrations` disagreeing with the schema. The key is arbitrary but
// fixed, so every runner contends on the same lock.
const migrationLockId = 728_441_903;

/**
 * How long a runner waits for that lock before reporting the contention.
 *
 * The wait used to be unbounded: `pg_advisory_lock` blocks until the lock is free, and
 * the only thing bounding it was `statement_timeout`. That timeout is 300s because a
 * large data migration legitimately takes minutes, so the *wait* inherited the *work's*
 * budget. A second build -- a preview deploy beside production, or two commits pushed
 * together -- sat on the lock for up to five minutes doing nothing, which is the whole
 * reason a redeploy could take several minutes.
 *
 * Twenty seconds is far longer than the ordinary case, where the holder is applying a
 * handful of files, and short enough that a contended build says so instead of hanging.
 */
const LOCK_WAIT_MS = 20_000;
const LOCK_POLL_MS = 1_000;

function wait(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Removes the transaction control statements a migration file carries.
 *
 * The runner wraps each file in its own transaction, but every migration file also opens
 * and closes one itself. Inside an open transaction the inner `BEGIN` is a no-op
 * ("there is already a transaction in progress") and the inner `COMMIT` ends the
 * runner's transaction early, so the marker INSERT that follows ran on its own and the
 * `ROLLBACK` in the error path could not undo anything the file had already applied. A
 * file that failed halfway left the schema partially migrated.
 *
 * The statements are stripped rather than removed from the files so each migration still
 * applies correctly when run directly through psql. They are matched one per line, which
 * is how they are written, so a string literal containing the word cannot be affected.
 */
function stripTransactionControl(sql) {
    return sql
        .split('\n')
        .filter((line) => !/^\s*(BEGIN|COMMIT|ROLLBACK|END)\s*;\s*$/i.test(line))
        .join('\n');
}

/**
 * Orders migration files by their leading number, not by their filename as text.
 *
 * `Array.prototype.sort()` on strings is lexicographic, so `'100_setup.sql'` sorts
 * before `'20_audit.sql'` and every migration numbered one hundred or more would be
 * applied before the ones it depends on. The numbering is well under 100 today, which
 * is exactly what makes this a trap rather than an observed failure: the day someone adds
 * a three-digit migration, `npm run migrate` applies it in the wrong order on a fresh
 * database -- and on an existing one it applies it after everything, because the earlier
 * migrations are already recorded as done and the ordering of the remainder is what
 * changes. The result is a schema that is missing whatever the out-of-order migration
 * assumed, with no error anywhere.
 *
 * The number is the leading run of digits. Files without one keep their relative order
 * and sort after the numbered ones, so a stray file is applied last rather than first.
 */
function compareMigrationFiles(a, b) {
    const numberOf = (name) => {
        const match = /^(\d+)/.exec(name);
        return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
    };

    const byNumber = numberOf(a) - numberOf(b);
    if (byNumber !== 0) return byNumber;
    // Same number, or neither has one: fall back to the filename so the order is at
    // least stable between runs of the same build.
    return a < b ? -1 : a > b ? 1 : 0;
}

async function migrationFiles() {
    const directory = path.join(__dirname, '..', 'db', 'migrations');
    return (await fs.readdir(directory))
        .filter((file) => file.endsWith('.sql'))
        .sort(compareMigrationFiles);
}

/**
 * The files this database has not recorded yet, in apply order.
 *
 * One query for the whole set. The previous version asked about each file individually,
 * so the deploy-time cost grew with the number of migrations ever written -- 77 round
 * trips on every single build, on a connection that was also holding the advisory lock
 * while it made them.
 */
async function pendingMigrations(client, files) {
    const applied = await client.query('SELECT name FROM schema_migrations');
    const done = new Set(applied.rows.map((row) => row.name));
    return files.filter((name) => !done.has(name));
}

/**
 * Takes the advisory lock, bounded by `LOCK_WAIT_MS`.
 *
 * Returns false when there is nothing left to lock for: while this runner waited, the
 * holder may have applied exactly the migrations it was waiting to apply. That is the
 * ordinary case when two builds race, and the loser should finish successfully rather
 * than wait for a lock it no longer needs. Returns true once the lock is held, and throws
 * when it is still contended at the deadline.
 */
async function acquireLock(client, files) {
    const deadline = Date.now() + LOCK_WAIT_MS;

    for (;;) {
        const result = await client.query(
            'SELECT pg_try_advisory_lock($1) AS locked',
            [migrationLockId]
        );
        if (result.rows[0] && result.rows[0].locked) return true;

        if ((await pendingMigrations(client, files)).length === 0) return false;

        if (Date.now() >= deadline) {
            throw new Error(
                `timed out after ${LOCK_WAIT_MS / 1000}s waiting for the migration lock. Another ` +
                'runner is applying migrations against this database, so this build did not ' +
                'wait for it; redeploy once that one has finished.'
            );
        }
        await wait(LOCK_POLL_MS);
    }
}

async function applyMigration(client, name, directory) {
    const sql = stripTransactionControl(await fs.readFile(path.join(directory, name), 'utf8'));
    await client.query('BEGIN');
    try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name]);
        await client.query('COMMIT');
    } catch (error) {
        // Best effort. A ROLLBACK that fails -- which is what happens when the
        // connection died rather than the statement being wrong -- must not be
        // allowed to escape this catch, because the rejection it raises replaces
        // the migration error with "connection terminated" and the operator is
        // left with a build failure that names no file and no line.
        await client.query('ROLLBACK').catch(() => {});
        throw new Error(`Migration ${name} failed: ${describeError(error)}`);
    }
    console.log(`Applied: ${name}`);
}

async function runMigrations() {
    const directory = path.join(__dirname, '..', 'db', 'migrations');
    // Read before connecting: a missing migrations directory is not a database problem
    // and should not be reported as one.
    const files = await migrationFiles();

    // `connect()` is inside the `try` because a failed connection must still close the
    // pool. It is the one query in this script most likely to fail before any migration
    // runs, and leaving the pool open on that path is what turns "the database is
    // unreachable" into a build that hangs until the platform kills it instead of one
    // that reports the reason and exits 1.
    let client;
    let locked = false;
    try {
        client = await pool.connect();
        // `statement_timeout` stays generous because a large data migration legitimately
        // takes minutes. `lock_timeout` is separate and short: its 300s sibling meant a
        // DDL wait was indistinguishable from slow work, and a build that stalls on a
        // lock is a fault rather than progress.
        await client.query("SET statement_timeout = '300s'");
        await client.query("SET lock_timeout = '15s'");

        await client.query(`
            CREATE TABLE IF NOT EXISTS schema_migrations (
                name TEXT PRIMARY KEY,
                applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
        `);

        const pending = await pendingMigrations(client, files);

        // The common case by a wide margin: every deploy runs this script and almost none
        // of them add a migration. It is now one connection and one query, with no
        // advisory lock and no per-file round trip -- which is what keeps a redeploy from
        // paying for the whole migration history on every push.
        if (pending.length === 0) {
            console.log(`Schema is up to date; none of ${files.length} migrations is pending.`);
            return;
        }

        console.log(`${pending.length} of ${files.length} migrations pending.`);

        locked = await acquireLock(client, files);
        if (!locked) {
            console.log('Schema is up to date; another runner applied the pending migrations.');
            return;
        }

        // Re-read under the lock: the runner that held it may have applied part or all of
        // this list between the first read and the lock being granted, and applying a
        // migration twice fails on the marker INSERT.
        const stillPending = await pendingMigrations(client, files);
        if (stillPending.length === 0) {
            console.log('Schema is up to date; another runner applied the pending migrations.');
            return;
        }
        for (const name of stillPending) {
            await applyMigration(client, name, directory);
        }
        if (stillPending.length > 0) {
            console.log(`Applied ${stillPending.length} migration${stillPending.length === 1 ? '' : 's'}.`);
        }
    } finally {
        // Released explicitly rather than relying on connection close, so a failure to
        // acquire the lock cannot leave the session holding it. Skipped when there is no
        // client, which is the case this `try` block was widened to cover.
        if (client) {
            if (locked) {
                await client.query('SELECT pg_advisory_unlock($1)', [migrationLockId]).catch(() => {});
            }
            client.release();
        }
        await pool.end();
    }
}

/**
 * A message worth putting in a build log.
 *
 * A connection failure reaches here as an `AggregateError` whose `message` is the empty
 * string, with the actual reason on `errors` -- so `error.message` prints as nothing and
 * the build fails with `Migration failed:` and no explanation. The pool carries a
 * `describeError` that walks the error and its causes; it is used when present so the
 * operator is told the host is refusing connections rather than being given a blank.
 */
function describeError(error) {
    if (typeof pool.describeError === 'function') return pool.describeError(error);
    return error?.message || String(error);
}

runMigrations().catch((error) => {
    console.error('Migration failed:', describeError(error));
    process.exitCode = 1;
});
