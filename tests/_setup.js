// Preloaded with `node --require ./tests/_setup.js` BEFORE any test file, so the
// very first require of the app already sees a test run:
//   - NODE_ENV=test: rate limits off, error detail on, sync is a no-op anyway
//   - sends blocked: no email / SMS / push can leave a test process (owner rule)
//   - no real .env: tests never touch a database; anything that needs one is
//     stubbed on the module seam (database.ping, a model method)
// Not named *.test.js, so the runner skips it.
process.env.NODE_ENV = "test";
process.env.SNIFFSPACE_BLOCK_ALL_SENDS = "1";
process.env.HEALTH_DB_TIMEOUT_MS = process.env.HEALTH_DB_TIMEOUT_MS || "200";
process.env.CORS_ALLOWED_ORIGINS = "http://localhost:5173, https://admin.example.test/";
process.env.ADMIN_SESSION_SECRET = process.env.ADMIN_SESSION_SECRET || "unit-test-session-secret-0123456789abcdef";
process.env.LARAVEL_BASE_URL = "http://laravel.test.invalid";
process.env.MAIL_FROM = "noreply@sniffspace.test";

/* No test reaches the network: an unstubbed request fails at once, as an unreachable server would.
   Since 26 Nov 2026 identity reads, searches and sends all go to the encryption service's API, so a
   test that forgets its stub must fail fast - never wait for a timeout, never reach a real host.
   laravel-and-mail-qc swaps in its own fetch to test the HTTP client itself. */
global.fetch = async () => {
  throw new TypeError("fetch failed (no network in tests: stub the seam instead)");
};
