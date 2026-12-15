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

## In a web folder (staging)

On staging this folder sits inside the web root, at `/sniff-admin-node/`, and Apache serves it.
The `.htaccess` here hands `/sniff-admin-node/api` and `/sniff-admin-node/health` to the Node app on
the same machine and refuses every other file in the folder (403), so the source cannot be read in a
browser. It needs Apache's `mod_rewrite`, `mod_proxy` and `mod_proxy_http`. The port in it (3004) must
be the one the app listens on: change both together if `PORT` is set to something else. Set
`TRUST_PROXY=1` in `.env` there, so the rate limits count each visitor and not Apache itself. Where
the folder is outside a web root, the file does nothing. Test: `tests/web-folder-htaccess.test.js`.
Apache opens a new connection to the app for each request passed on this way; where the site's own
Apache configuration can be changed, a `ProxyPass` for `/sniff-admin-node/api` there does the same job
and reuses connections (keep the refusal rule in this file either way).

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
| `LARAVEL_BASE_URL` | The Laravel encryption service's address, up to and including its folder, with no `/api` at the end: the same value the main API has as `LARAVEL_LIVE_PATH` and the sign-in page as `ENCRYPTION_API_URL` (on staging: `https://stagingenc.sniffspace.com.au/snifflaravel`; `http://` there answers a redirect on every path, which turns the POST into a GET: sign-in then says 503 when the folder is missing, and "This sign-in link is not valid" when the folder is right, because Laravel answers that GET with a 405). The sign-in token is checked at `<this>/api/checkUserAuthApi`. A wrong address answers 503 "Sign-in is not available right now", and the error log says `Laravel token check unavailable: unreadable`. An `http://` address in production also needs `LARAVEL_ALLOW_HTTP=1`. |

The way back is `POST /api/auth/auth-app {chkkey, token}`. `chkkey` names the `dtm_user_auth` row the
sign-in page wrote: the row must be open, it is closed at once (a link works once, and the encrypted
email and password the page keeps in it are wiped), `token` is checked with Laravel's
`/api/checkUserAuthApi`, then the same people rule as the password sign-in applies. Remove either
key and the admin's own two-step form works as before.

## Chat list and history

The inbox and the message history accept `include_space_time=false` on `GET /api/chat` and `GET /api/chat/:id/messages`. This skips the historical booking lookup for screens that show a single timestamp. Omitting the option includes the space-local values where available. Message history uses `before_id` for earlier messages and returns the total for the complete search.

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

All offset lists return the exact total and a `pagination` object with the displayed range, page choices, allowed page sizes and previous/next destinations. The Chat inbox accepts `archived=no` (Active) or `archived=yes` (Archive) and returns both tab counts for the current filters. A conversation is archived in the admin when neither participant has it active.

The booking calendar accepts `month=current` or `YYYY-MM`, inclusive `date_from` and `date_to`, status and state. The month response supplies its grid, labels and permitted navigation. The selected day and the paged range follow the same access-code window as the Bookings list.

`GET /api/time-conversions` accepts an ISO `instant`, the browser's IANA `computer_zone` and an optional `space_zone`. It requires a signed-in admin and returns a `time_conversion` envelope with rows containing `kind`, `code`, `note`, `time` and the full `date`. Invalid values return HTTP 400. Opening a time card makes this request on demand.

### Dashboard reporting and record activity

Dashboard readers can request these resources with the existing admin session.

| Read | Result |
| --- | --- |
| `GET /api/dashboard` | Totals, comparison dates, labelled status groups and filter choices. |
| `GET /api/dashboard/income` | Commission, sales, completed visits and monthly figures for the summary's period and state. An explicit `year` selects an annual view. Money values are integer cents. An undefined average or share is `null`. |
| `GET /api/dashboard/map` | Current space listings grouped by public suburb centre for the selected state, with geographic bounds, an exact listing count and the number without a locality match. |
| `GET /api/dashboard/map/records` | Named spaces at their saved listing coordinates with exact coverage and server pagination. Supports `state`, `search`, `page`, `per_page` and either `pin` or `unlocated=1`. Listings at identical coordinates share a pin. |
| `GET /api/dashboard/options` | Available states and periods, including on an incomplete custom-date link. |
| `GET /api/spaces/map-config` | The browser Maps configuration for dashboard viewers and space editors. The response sets `Cache-Control: no-store`. |
| `GET /api/spaces/{id}/history` | That space's activity. Choose `source=app` or `source=old_site`. |
| `GET /api/dogs/{id}/history` | That dog's activity. Free-text summaries require an open identity access window. |

Dashboard summary and map accept `period`, `state` and inclusive `from` and `to` dates for custom periods. Bookings use confirmed and completed visits in that date range. Space totals reflect the listing inventory. A missing suburb match contributes to the total and the unlocated count. Node supplies page ranges, destinations and labels on paginated records.

The space map requires `dashboard.view` and `spaces.view` to show records. It shows locality while locked and supplies the saved listing address after the existing access-code check. Reporting dates apply to bookings and finance. The map shows current space listings for the selected state and search.

## Activity logs

`GET /api/logs` returns the intersection of the selected Sydney dates, entry, person, type, reference, role and literal search. Either supported sort uses the entry ID to resolve ties. The pagination object supplies the range, page size and available destinations. On a small selection, reuse `snapshot` as `after` when requesting a numbered page. For a larger selection, use `cursor`, `previous_cursor` or `first_cursor` with the page supplied by Node. A null total means the search is still in progress. Exact totals and labelled row outcomes are calculated on the server.

`GET /api/logs/types` returns actual type suggestions and identifies sampled counts. `GET /api/logs/:id` uses `text_page.next` and `text_page.previous` as the optional `part` for long stored text. Private payloads require the current access-code grant.

`GET /api/logs/export` accepts the same filters and ordering. Supply the list's `snapshot` or `first_cursor` as `snapshot` to export the same selection. A final CSV record starting with `# continuation` supplies `after` for the next part. Send only that export cursor with the original filters when continuing. All four routes require `logs.view`. A busy worker returns HTTP 429 with `Retry-After`; a database deadline before streaming returns HTTP 503.

## SS Bank reporting and reconciliation

SS Bank reads the existing booking settlement fields. A receipt contributes to provider payment, fee and net totals only if it matches the payment method and external amount and the stored values balance to the cent. Wallet credit, platform income and gateway receipts have separate meanings.

- `GET /api/transactions/ss-bank` requires `finance.view`. It returns the all-time running balance, calendar months, year-to-date figures and, when available, the current sync job. A failed job check leaves the ledger readable.
- `GET /api/transactions/provider-bookings` supports exact booking IDs, inclusive `date_from` and `date_to`, provider, booking status and sync status. Optional pairs `guest_min/max`, `paid_min/max`, `fee_min/max` and `net_min/max` take dollar amounts with up to eight whole digits and two decimal places. Zero is a valid bound. Returned amounts are in cents. Use `amounts=1` for booking and wallet figures and `period=1` for the breakdown. Dates alone return `date_ledger`, which includes completed visits and credits issued on Sydney dates. Other selections return `period`, which cannot attribute account-wide credits to individual receipts. Booking details require `bookings.view`. The access code still controls identities.
- `POST /api/transactions/ss-bank/sync/start` accepts an empty JSON object. It requires both `finance.view` and `finance.adjust` and accepts a single background worker. The same database advisory lock protects the scheduled and manual paths. The original `POST /api/transactions/ss-bank/sync` remains available to older clients for a single bounded batch.
- `GET /api/transactions/ss-bank/sync/status` requires `finance.view`. It reads progress without starting a job or counting pending bookings. A different process holding the lock appears as `external`. The hosting process holds the progress counters. Route requests to the same process for detailed progress and stop controls.
- `POST /api/transactions/ss-bank/sync/stop` requires both permissions and the current `job_id`. A stale job returns HTTP 409. A pause preserves verified receipts. After a process restart, use Sync to continue from the stored queue.

The worker holds one connection, reads at most 25 bookings per batch and waits between batches. It pauses on throttling, repeated provider failures or competing changes. Opening a page never starts this worker. Keep scheduled runs and live provider access outside offline QC. Report reads have database deadlines, share identical work in flight and reject overload with HTTP 429. On a timeout, narrow the date window or search by exact reference.
