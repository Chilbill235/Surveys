# HoodBits

HoodBits is a crypto casino built as one Express application with a PostgreSQL
ledger. It serves the lobby, the provably-fair Originals, blackjack, auto
roulette, the cashier, rewards, VIP levels, and the account area from the same
Node process.

There is no offer wall, survey wall, advertiser catalogue, or postback flow in
this codebase. The product is the casino.

## Quick start

1. Copy `.env.example` to `.env` and set `DATABASE_URL`, `JWT_SECRET`, and
   `APP_BASE_URL`.
2. Run `npm install`.
3. Run `npm run migrate`.
4. Run `npm start` and open `http://localhost:3000`.

`APP_BASE_URL` must be the public origin. Deposit providers send their webhooks
there, and OAuth callbacks are built from it. A `localhost` value in production
means payments confirm at the provider but never reach this app.

## Environment

The full, commented template is `.env.example`. The important variables are:

| Variable | Required | What it does |
| --- | --- | --- |
| `DATABASE_URL` | yes | PostgreSQL connection string. |
| `JWT_SECRET` | yes | Signs session tokens. Use a long random value. |
| `APP_BASE_URL` | yes | Public origin used for OAuth callbacks, reset links and webhook URLs. |
| `PORT` | no | HTTP port. Defaults to `3000`. |
| `DATABASE_SSL`, `DATABASE_CA_CERT` | no | TLS for managed PostgreSQL. |
| `CRON_SECRET` | recommended | Protects scheduled deposit reconciliation. |
| `NOWPAYMENTS_API_KEY`, `NOWPAYMENTS_IPN_SECRET` | for crypto | Enables crypto deposits and the IPN credit path. |
| `NOWPAYMENTS_EMAIL`, `NOWPAYMENTS_PASSWORD`, `NOWPAYMENTS_2FA_SECRET` | for payouts | Credentials for automatic crypto withdrawals. |
| `BREVO_API_KEY`, `EMAIL_FROM` | for email | Verification, password reset and receipts. |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | for Google | Enables Google sign-in and account linking. |
| `X_CLIENT_ID`, `X_CLIENT_SECRET` | for X | Enables X.com sign-in and account linking. |
| `GOOGLE_LOGIN_REDIRECT_URI`, `X_LOGIN_REDIRECT_URI` | no | Override the **sign-in** callback URL when it is not under `APP_BASE_URL`. |
| `GOOGLE_REDIRECT_URI`, `X_REDIRECT_URI` | no | Override the **account-linking** callback URL when it is not under `APP_BASE_URL`. |

### Google sign-in / linking

1. Open <https://console.cloud.google.com/apis/credentials>.
2. Create or select a project.
3. Configure the OAuth consent screen. For testing, add your own account under
   **Test users**.
4. **Create credentials → OAuth client ID → Web application**.
5. Add both authorised redirect URIs:
   - `<APP_BASE_URL>/api/auth/oauth/google/callback` — sign in with Google
   - `<APP_BASE_URL>/api/user/account-settings/oauth/google/callback` — Connect
     Google from Account → Settings
6. Put the client ID and secret in `GOOGLE_CLIENT_ID` and
   `GOOGLE_CLIENT_SECRET`, then restart the server.

Without both values the Connect dialog stays in manual-label mode. The two
redirect URIs are separate flows; registering only one leaves the other broken.

### X.com sign-in / linking

1. Open <https://developer.x.com/en/portal/dashboard>.
2. Create a project and an app.
3. **User authentication settings → Set up**.
4. Enable **OAuth 2.0**, type **Web App, Automated App or Bot**.
5. Add both callback URLs:
   - `<APP_BASE_URL>/api/auth/oauth/x/callback` — sign in with X
   - `<APP_BASE_URL>/api/user/account-settings/oauth/x/callback` — Connect X.com
     from Settings
6. Set the website URL to your public origin and grant at least `users.read`.
7. Put the OAuth 2.0 client ID and secret in `X_CLIENT_ID` and `X_CLIENT_SECRET`,
   then restart.

X uses PKCE. The verifier is stored server-side with the one-time state row and
never reaches the browser.

## Provably fair seeds

Every round commits to a server seed before the outcome is known and publishes
its SHA-256 hash. The seed is revealed when the round settles.

Server seeds are generated as:

```text
HoodBit-<Game>-<HouseEdge>-<random>
```

For example: `HoodBit-Dice-1%-4f0c…`. The game segment identifies the table, the
edge segment records the 1% house edge, and the random tail makes each round
unique. A fully deterministic `HoodBit-Game-HouseEdge` value would repeat the
same seed for every player and would not be fair.

The fairness page replays a settled round from the seed, client seed and nonce.
Game payouts use `EDGE_KEEP = 0.99`, so the expected return is 99%.

## Cashier

The Deposit tab has two ways to pay:

- **Address or QR** creates or reuses the account's permanent deposit address.
- **Pay from wallet** connects an EIP-6963/legacy EVM browser wallet, quotes the
  amount in USD, estimates the network fee, and asks the wallet to sign and send
  the transaction.

A wallet linked in **Account → Settings** is shown in the Deposit tab even before
an extension is connected. The extension still has to be connected to sign; the
panel asks for that at the moment of payment instead of hiding the amount UI.

Deposits are credited only after the provider confirms them, and the credit is
idempotent. The address/QR path and the wallet path both end in the same
confirmed-deposit ledger.

## Rewards and rakeback

Rakeback is a share of wager volume, not of deposits. The level's Rewards Share
is split across four products, each with its own window:

| Product | Window | Share of Rewards Share |
| --- | --- | --- |
| Instant | last 30 days | 20% |
| Daily | last 24 hours | 30% |
| Weekly | last 7 days | 25% |
| Monthly | last 30 days | 25% |

Because the windows differ, the four cards show different amounts unless the
account wagered exactly the same amount in every window. A claim resets that
product's window. The Rewards tab also loads its tier table separately, so a
failed balance request cannot leave the Level Benefits panel stuck on
"Loading tiers…".

## Session storage

The browser tab stores the session under `hoodbitsCasinoSession`. A one-time
migration reads the old key, copies a valid token into the new slot, and removes
the old one, so deploying the rename does not sign open tabs out.

## Scripts

| Command | Purpose |
| --- | --- |
| `npm start` | Start the server. |
| `npm run dev` | Start with nodemon. |
| `npm run migrate` | Apply database migrations. |
| `npm test` | Node test runner. |
| `npm run check` | Frontend, runtime, responsive, contrast and accessibility checks. |
| `npm run smoke` | Route smoke tests. |
| `npm run smoke:ui` | Browser smoke tests. Set `BASE_URL` to the running origin. |
| `npm run reconcile` | Re-check pending deposits against the provider. |

## Security notes

- Session tokens live in `sessionStorage`, not `localStorage`.
- Passwords are stored as scrypt hashes; reset tokens are stored only as hashes.
- Deposit and withdrawal webhooks are verified before any balance mutation.
- Provider secrets belong in the server environment and never in browser code.
- `.env` is ignored by git. `.env.example` is the only environment file that
  should be committed.
