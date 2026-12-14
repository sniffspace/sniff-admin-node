// Page builder P2.1d (owner's decision, 10 December 2026), design section 17: "Preview tickets are random,
// short-lived, tied to one page and one admin, and never indexed."
// "Preview in a new tab" and "View on phone" open a page's open draft by a link. The admin server makes the
// link here; the app's server (sniff-node) checks it. They share no safe secret, so the owner chose a small
// table both can read, dtm_page_preview (sniff-node/scripts/page-builder-preview-2026-12-10.sql): it keeps only
// the SHA-256 of each ticket, so a copy of the table opens nothing.
// A ticket is 32 random bytes (43 characters in the link) and works for 60 minutes. An admin keeps at most 5
// working links a page: a sixth ends the oldest. Links that ran out of time are cleared when the next one is
// made, a few at a time; there is no cron. Times are UTC text, written here and compared as UTC, so neither
// server's own time zone matters (the database's session zone is the machine's).
const crypto = require("node:crypto");
const { sequelize } = require("../../bootstrap/database");
const log = require("../../helpers/log.helper");
const { appBase } = require("../pages/pages.preview");
const { affectedOf } = require("./builder.versions");

const TTL_MINUTES = 60;
const MAX_LIVE = 5;
const ONLY_PAGE = "Only a page can be previewed on its own.";
const NOT_FOUND = "That page can't be found. Save it first.";
const WRONG_TYPE = "This page is still looked after by the Page manager, so the page builder can't preview it yet.";

const SQL = Object.freeze({
  /* The page's main row, through uq_page_main_entry; never its content. */
  MAIN: "SELECT id, slug, content_type FROM dtm_page WHERE main_entry = :entry",
  /* Whether it has an open draft, through uq_page_open_draft; never the draft's content. */
  HAS_DRAFT: "SELECT id FROM dtm_page WHERE open_draft_of = :main",
  /* Links that ran out of time, oldest first and a few at a time, through idx_page_preview_expiry. */
  CLEAR_EXPIRED: "DELETE FROM dtm_page_preview WHERE expires_at <= :now ORDER BY expires_at LIMIT 100",
  /* This admin's working links for this page, oldest first, through idx_page_preview_owner. */
  MINE: "SELECT id FROM dtm_page_preview WHERE page_id = :page AND admin_id = :admin AND expires_at > :now ORDER BY expires_at, id",
  END_OLDEST: "DELETE FROM dtm_page_preview WHERE id IN (:ids)",
  /* Only the ticket's fingerprint is written; the ticket itself goes back to the admin and nowhere else. */
  INSERT: "INSERT INTO dtm_page_preview (ticket_hash, page_id, admin_id, expires_at, created_date) VALUES (:hash, :page, :admin, :expires, :now)",
  REVOKE: "DELETE FROM dtm_page_preview WHERE page_id = :page AND admin_id = :admin",
});

const ok = (message, type, data) => ({ status: "1", code: 200, type, message, data });
const fail = (code, type, message, data = null) => ({ status: "0", code, type, message, data });
const run = (sql, replacements) => sequelize.query(sql, { replacements });
const rowsOf = async (sql, replacements) => (await run(sql, replacements))[0];
const utc = (date) => date.toISOString().slice(0, 19).replace("T", " ");
const hashOf = (ticket) => crypto.createHash("sha256").update(ticket, "utf8").digest("hex");
const record = (actor, entry, logType, what, newData) => log.writeActivity({ user: actor.user, logType, description: `${entry.name || entry.key} (page:${entry.key}): ${what} by admin ${actor.id}`, newData: { entry: `page:${entry.key}`, ...newData } });

/**
 * The page's main row, when the entry is a page.
 *
 * @param {{kind: string, key: string}} entry - The entry.
 * @returns {Promise<({main: object}|{problem: object})>} The row, or the answer to send instead.
 */
async function pageOf(entry) {
  if (!entry || entry.kind !== "page") return { problem: fail(400, "validation", ONLY_PAGE, { field: "kind" }) };
  const [main] = await rowsOf(SQL.MAIN, { entry: `page:${entry.key}` });
  return main ? { main: { ...main, id: Number(main.id) } } : { problem: fail(404, "not_found", NOT_FOUND) };
}

/**
 * Where the link opens the page in the app.
 *
 * @param {string} slug - The page's address without the leading slash ('' is the home page).
 * @param {string} ticket - The ticket (URL-safe characters only).
 * @returns {(string|null)} The address, or null when the app's address is not set as an http(s) address.
 */
function appUrl(slug, ticket) {
  const root = appBase(process.env.FRONTEND_BASE_URL);
  return root ? `${root}/${String(slug || "")}?builder_preview=${ticket}` : null;
}

/**
 * Makes a preview link to the page's open draft, for this admin.
 *
 * @param {{kind: string, key: string, name: string}} entry - The page.
 * @param {{id: number, user: object}} actor - The signed-in admin.
 * @param {{now?: Date}} [options] - The moment, for tests.
 * @returns {Promise<object>} The ticket (given once, never stored), when it ends, and the app address; or
 *   400 (not a page), 404 (no such page), 409 (kept by the Page manager, or no draft).
 */
async function create(entry, actor, { now = new Date() } = {}) {
  const found = await pageOf(entry);
  if (found.problem) return found.problem;
  const { main } = found;
  if (main.content_type !== "blocks") return fail(409, "wrong_type", WRONG_TYPE);
  const [draft] = await rowsOf(SQL.HAS_DRAFT, { main: main.id });
  if (!draft) return fail(409, "no_draft", "There is no draft to preview: save the page first.");
  const at = utc(now);
  await run(SQL.CLEAR_EXPIRED, { now: at });
  const live = await rowsOf(SQL.MINE, { page: main.id, admin: Number(actor.id), now: at });
  if (live.length >= MAX_LIVE) await run(SQL.END_OLDEST, { ids: live.slice(0, live.length - MAX_LIVE + 1).map((row) => Number(row.id)) });
  const ticket = crypto.randomBytes(32).toString("base64url");
  const expires = new Date(now.getTime() + TTL_MINUTES * 60 * 1000);
  await run(SQL.INSERT, { hash: hashOf(ticket), page: main.id, admin: Number(actor.id), expires: utc(expires), now: at });
  await record(actor, entry, "Builder preview link made", `a preview link working until ${expires.toISOString()} made`, { expires_at: expires.toISOString() });
  const root = appBase(process.env.FRONTEND_BASE_URL);
  return ok(`Preview link made. It works for ${TTL_MINUTES} minutes.`, "builder_preview", { ticket, expires_at: expires.toISOString(), minutes: TTL_MINUTES, app_url: appUrl(main.slug, ticket), preview_url: root ? `${root}/builder-preview#${ticket}` : null });
}

/**
 * Ends every preview link this admin made for this page.
 *
 * @param {{kind: string, key: string, name: string}} entry - The page.
 * @param {{id: number, user: object}} actor - The signed-in admin.
 * @returns {Promise<object>} How many links ended; or 400 (not a page), 404 (no such page).
 */
async function revoke(entry, actor) {
  const found = await pageOf(entry);
  if (found.problem) return found.problem;
  const ended = affectedOf(await run(SQL.REVOKE, { page: found.main.id, admin: Number(actor.id) }));
  if (ended > 0) await record(actor, entry, "Builder preview links ended", `${ended} preview link(s) ended`, { ended });
  return ok(ended ? "Your preview links for this page have ended." : "You had no working preview links for this page.", "builder_preview_ended", { ended });
}

module.exports = { SQL, TTL_MINUTES, MAX_LIVE, create, revoke };
