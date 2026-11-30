# sniff-admin-node

The SniffSpace **admin API** — the Node.js replacement for the old myAdmin PHP panel. It reads and
writes the **same database** the customer app (`sniff-node` / `sniff-react`) uses, and follows the
same conventions, so one team can work across both services.

Plan, scope and progress: `../docs/ADMIN-REBUILD-PLAN.md` (in the workspace root repository).

## Run it

```
cp .env.example .env      # fill in DB_* and ADMIN_SESSION_SECRET
npm install
npm run dev               # nodemon, http://localhost:3004
npm test                  # node:test + supertest, no database needed
npm start                 # production: node src/server.js
```

`NODE_ENV` must be exactly `development`, `test` or `production` — anything else refuses to start.
`/health` (outside `/api`) answers 200 only when the database answers within `HEALTH_DB_TIMEOUT_MS`.

## Layout

```
src/
  server.js                 entry: .env from this folder, env gate, connect, listen, graceful stop
  bootstrap/app.js          helmet, CORS allow-list, JSON 1 MB, /health, rate limit, /api, 404, errors
  bootstrap/database.js     the one Sequelize instance (UTC, no sync - the schema is owner-run SQL)
  config/paths.js, env.js   paths from the code's own folder; NODE_ENV + required-key rules
  helpers/response.helper   the envelope {success:"1"|"0", message, type, data} + list()
  helpers/pagination.helper server-driven tables: page / per_page / sort / order, deterministic order
  middlewares/              error (envelope, no stack to clients), rate-limit, auth + permission, activityLog
  models/index.js           the legacy tables, shared by every module (one place, typed as the DB holds them)
  services/                 outside systems only: laravel, identity, identity-access, mail, s3, gateway, send-guard
  routes/index.js           every module mounts here (/health is mounted in bootstrap/app.js)
  modules/<module>/         <module>.routes.js  .validator.js  .controller.js  .helper.js  [.queries.js]  [.<part>.js]
scripts/                    one-off tools; sibling-repos.js says where sniff-node and the old site are
tests/                      _setup.js preloaded; _<helper>.js shared helpers; one *-qc.test.js family per module
```

## File names and layers

Every file name says which module it belongs to and what its job is: `<module>.<role>.js`, kebab-case.

| File | Its one job | Example |
|---|---|---|
| `<module>.routes.js` | URLs, the permission each needs, validation and middleware - no logic | `gift-cards.routes.js` |
| `<module>.validator.js` | the Joi schemas for that module's requests | `spaces.validator.js` |
| `<module>.controller.js` | reads the checked request, calls the helper, sends the envelope | `bookings.controller.js` |
| `<module>.helper.js` | the module's business logic | `coupons.helper.js` |
| `<module>.queries.js` | the module's raw SQL | `dashboard.queries.js` |
| `<module>.<part>.js` | a large helper split by part | `bookings.cancel.js`, `finance.payouts.js`, `dogs.status.js` |
| `src/services/<name>.service.js` | talking to an outside system (Laravel, S3, mail, Stripe/PayPal) | `laravel.service.js` |
| `src/helpers/<name>.helper.js`, `src/middlewares/<name>.middleware.js` | shared by several modules | `db-date.helper.js`, `rate-limit.middleware.js` |

Copied code keeps the app's own names: `bookings/app/`, `finance/app/` and `spaces/calendar/app/`,
plus `helpers/privacyContent.rules.js` and `helpers/storedText.helper.js`, are character-for-character
copies of sniff-node files, so their names match sniff-node's. Tests compare them with sniff-node;
never edit them by hand, copy them again. When sniff-node is not next to this folder, run those
checks with `SNIFF_NODE_DIR=<path to sniff-node> npm test`. Without it they are listed as skipped.

## Rules that every module keeps

- Route → Joi validator → controller → helper (→ queries / models). Envelope on every answer, friendly
  Australian-English messages, HTTP 200/400/401/403/404/409/422/429/500.
- Every route behind the admin session; every write names the permission it needs.
- Every write leaves a `dtm_log` row (old/new diff) with secrets redacted.
- Money is integer cents; refund / cancel / mark-paid are idempotent and single-flight.
- Lists are server-driven; every filter has tests for empty, one, many, impossible, combined.
- No email / SMS / push ever leaves a test or a local run (`SNIFFSPACE_BLOCK_ALL_SENDS=1`).
- The schema is never changed by code: new tables/columns ship as reviewed SQL the owner runs.

## Sign-in settings

| Key | What it does |
|---|---|
| `ADMIN_AUTH_URL` | The SniffSpace sign-in page's admin address (sniff-new-authentication `/admin`). With `AUTH_APP_CRYPTO_KEY`, admins sign in there, myAdmin's way, and the admin's own password steps answer 403 `sign_in_elsewhere`. |
| `AUTH_APP_CRYPTO_KEY` | The sign-in page's `CryptoHelper` key (`app/Helpers/CryptoHelper.php`), to read the link it sends back. A secret: `.env` only. |

The way back is `POST /api/auth/auth-app {chkkey, token}`. `chkkey` names the `dtm_user_auth` row the
sign-in page wrote: the row must be open, it is closed at once (a link works once, and the encrypted
email and password the page keeps in it are wiped), `token` is checked with Laravel's
`/api/checkUserAuthApi`, then the same people rule as the password sign-in applies. Remove either
key and the admin's own two-step form works as before.

## Finance settings (host payouts, invoices, SniffBank)

| Key | Needed for | Notes |
|---|---|---|
| `INVOICE_PDF_DIR` | invoice files | Optional. Default `media/pdf/invoice` inside this folder (the old site's structure). On the server it must be the folder the app's Invoices list reads - sniff-node's own `INVOICE_PDF_DIR` - so point both at the same folder. |
| `INVOICE_PDF_BASE_URL` | the payout email's "Download Invoice" button | Optional. The public address that folder is served from; without it the email says to download the invoice from the account. |
| `INVOICE_SITE_URL` | the invoice's logo / website link | Optional, default `https://www.sniffspace.com.au`. |
| `STRIPE_SECRET_KEY` | the gateway fee on a SniffBank transfer (card payments) | The app's own key. Only read requests (PaymentIntent, charges); nothing is created or refunded. |
| `PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET`, `PAYPAL_MODE` (or `PAYPAL_BASE_URL`) | the gateway fee (PayPal payments) | The app's own app. Only read requests (captures, orders, transaction search - Transaction Search must be switched on for the PayPal app to look up older payments). |
| `GATEWAY_TIMEOUT_MS` | Stripe / PayPal requests | Optional, default 10000. |

Deploy day, once: copy the invoice PDFs the old admin already made (`<old site>/media/pdf/invoice/*.pdf`)
into the new folder, or point `INVOICE_PDF_DIR` at the old folder - otherwise hosts' existing invoices
disappear from the app's Invoices list (it only lists invoices whose file exists).
