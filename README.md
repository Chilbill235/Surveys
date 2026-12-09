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
| `NOWPAYMENTS_EMAIL`, `NOWPAYMENTS_PASSWORD`, `NOWPAYMENTS_2FA_SECRET` | for payouts | Credentials for automatic crypto withdrawals, and for the provider customer sync. |
| `NOWPAYMENTS_CUSTOMERS` | no | Set to `true` to create a NOWPayments custody sub-partner for each depositor. Needs Extended Custody on the merchant account; the local customer record is written either way. |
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

### Permanent crypto deposit addresses

Each account gets one address per coin, stored in `user_wallets` and reused for
every later deposit of that coin. `POST /v1/payment` is still what mints it -- the
provider has no "create address" call -- so the first request for a coin creates
one payment and every request after it returns the saved address without calling
the provider again.

A permanent address has no agreed amount. The figure used to mint it is only the
provider's own per-coin minimum, and the panel shows no amount for the user to
match. What is credited is the fiat value of `actually_paid` at the moment it
arrives, never `price_amount`, and both `finished` and `partially_paid` are
credited: the vendor assigns `partially_paid` to repeat sends and to sends that
come in under the mint figure, and dropping those meant money reached the
provider's wallet and never reached a balance. If a payment is topped up later,
only the increase is credited, using the running total in `actually_paid`.

Because the address outlives the payment that minted it, an arrival can have no
callback at all -- the provider documents that "no callbacks are sent after a
payment expires". The reconciliation sweep therefore also lists recent payments
with `GET /v1/payment/` and credits any that resolve to a saved address, which is
the only path that can see money the IPN never announced.

Payments are tagged for the provider's dashboard with `order_id`, which is
`perm_<userId>_<currency>` for a permanent address and the local deposit id for a
quoted one. That is the tracking the Payment API offers: there is no customer
object on a payment, and the vendor's Customer Management API is a separate
Custody/sub-partner product with its own onboarding rather than a field here.

A send of the wrong asset is credited for its USD value but is not added to the
holdings of the coin the address is for, since the quantity belongs to a
different asset.

The address itself never expires. The provider's payment object behind it does
(lapsed after seven days), which is why the reconciliation sweep exists and why
an expiry sweep is explicitly forbidden from closing a wallet-backed row: the
customer can still pay an address they were told was permanent.

### Customer records

`POST /v1/payment` has no customer field, so a payment on its own does not say
who paid. The first time an account's deposit is credited, a row is written to
`nowpayments_customers` with their email, username and display name as they were
at that moment, plus the customer name used for the provider (`hb-<userId>`).
That record is kept even when the provider side is switched off, because it is
the identity a support question is answered from.

Provider-side customers are a separate product: a Custody sub-partner created
with `POST /v1/sub-partner/balance`, whose only identity field is a unique name
(30 characters, and explicitly not an email). Deposits made through
`/v1/sub-partner/payment` would settle into that sub-account's own balance
rather than the master balance this app credits, so this build creates the
customer for tracking and keeps taking payments through the ordinary payment
API. Creation is off unless `NOWPAYMENTS_CUSTOMERS=true`, needs the payout JWT
credentials, and never blocks or fails a deposit. `GET
/api/user/owner/nowpayments-customers` lists the registry and says why provider
ids may be absent.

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

## Identity verification

Every account must be verified before it can deposit, withdraw, bet, tip, redeem a
promo code or claim a bonus. The gate is `src/middlewares/requireVerified.js`, and
every refusal is `403` with `code: "KYC_REQUIRED"`, which the browser turns into the
verification prompt.

A player verifies at `/verify` through Didit's hosted flow: a government ID scan, passive
liveness, and a face match between the selfie and the document. The server creates the
session, then fetches the decision from Didit before changing the account. A redirect or a
webhook body alone never verifies anyone.

Didit has a free sandbox and a monthly free credit; create a workflow that collects an ID
document and a selfie, then set the variables below. Without them the page offers a
manual-review form only, and metadata submissions are never auto-approved. Held
submissions appear in the operator queue (`GET /api/user/owner/kyc`) and can be approved or
rejected with `POST /api/user/owner/kyc/:userId/review`.

The webhook is `POST /api/kyc/didit/webhook`. In the Didit dashboard add that URL as a
webhook and subscribe to **Verifications → `status.updated` only**. Do not select the
`data.updated` event or any Users, Businesses, Activity, Transactions, Travel Rule, Wallet,
Messages, Contact, Workflows, Rule suggestions, Investigator, Bank verification or
Authentication events; this handler only needs verification status changes, and every
selected event is another signed request to process. Copy the webhook secret into
`DIDIT_WEBHOOK_SECRET`. Verify it with Didit's simple signature (`X-Signature-Simple`); the
handler then re-fetches the decision from the API. A decision that returns a date of birth
under 18 bans the account immediately and records the reason, provider reference and device
details for `/banned`.

Apply the schema first:

```bash
npm run migrate
```

Configuration (all optional):

| Variable | Purpose |
| --- | --- |
| `DIDIT_API_KEY` | Didit server API key. Required for the hosted ID + selfie flow. |
| `DIDIT_WORKFLOW_ID` | Didit workflow configured for ID document + liveness + face match. |
| `DIDIT_WEBHOOK_SECRET` | Secret used to verify `X-Signature-Simple` on the Didit webhook. |
| `KYC_AUTO_APPROVE` | Legacy manual-form auto-approval. Default `false`; set `true` only if you deliberately accept metadata-only checks. |
| `KYC_BLOCKED_COUNTRIES` | Additional ISO codes that cannot verify. The shared jurisdiction policy is applied as well. |
| `KYC_HASH_PEPPER` | Pepper for the document hash in the manual fallback. Defaults to `JWT_SECRET`; set it separately. |
| `IPQS_API_KEY` | Enables one IPQualityScore lookup per verification submission. Unset means the check is skipped, not failed. |
| `GEO_ALLOWED_COUNTRIES` | Licensed-market allowlist. When set, every country not named is refused. |
| `GEO_BLOCKED_COUNTRIES` | Extra countries to refuse in addition to the built-in prohibited/sanctioned list. |
| `GEO_EXEMPT_COUNTRIES` | Removes specific countries from the built-in list. Use only with a licence that covers them. |
| `GEO_ALLOW_US` | Emergency switch. Set `false` to refuse the entire US; otherwise the state policy applies. |
| `GEO_BLOCKED_US_STATES` | Extra two-letter US states to refuse on top of the built-in sweepstakes-prohibited list. |
| `GEO_ALLOWED_US_STATES` | Optional US state allowlist. When set, only these states are accepted and the denylist is ignored. |

The country header (`cf-ipcountry`, or `x-vercel-ip-country`) and US state header
(`cf-region-code`, or `x-vercel-ip-country-region`) drive `/src/middlewares/geoGuard.js`.
Money, account, identity and sign-up requests are refused with `451 GEO_*`; product pages
redirect to `/restricted`. A missing country is refused outside local development. Blocked
countries should also be blocked at the edge (Cloudflare WAF) so those requests never reach
the app, and a VPN/proxy check belongs there too.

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
