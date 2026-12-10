// Page manager (owner, 2026-12-08): the admin's preview is the app's own page, so the admin sees
// exactly what publishing would show. The admin frames the app's page with ?page_preview=<ticket>;
// the app asks sniff-node (GET /api/page-preview/:key) for the page with its SAVED draft laid over
// it, and sniff-node works out the same ticket from the same draft row before it does.
const crypto = require("node:crypto");

/**
 * The ticket that opens one saved draft in the app: the first 32 characters of the SHA-256 of the
 * draft's page, version, revision and edits (as stored). sniff-node works it out the same way
 * (pinned in both servers' tests). It cannot be guessed without the draft's own edits, and the next
 * save, a publish or a discard ends it.
 *
 * @param {{screen_key: string, version: number, revision: number, edits: string}} row - The draft row.
 * @returns {string} Thirty-two lowercase hex characters.
 */
function previewTicket(row) {
  const text = `page-preview|${row.screen_key}|${Number(row.version)}|${Number(row.revision)}|${String(row.edits)}`;
  return crypto.createHash("sha256").update(text).digest("hex").slice(0, 32);
}

/**
 * The app's address with no trailing slash, or "" when it is not an http(s) address.
 *
 * @param {string|undefined} base - The app's address (FRONTEND_BASE_URL).
 * @returns {string} The address to put a page's path after.
 */
function appBase(base) {
  const value = String(base || "").trim().replace(/\/+$/, "");
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? value : "";
  } catch {
    return "";
  }
}

/**
 * Where the admin sees a page in the app: the live page, and the saved draft when there is one.
 *
 * @param {string|undefined} base - The app's address (FRONTEND_BASE_URL).
 * @param {{key: string, path: string}} page - The page, from the registry.
 * @param {{version: number, revision: number, edits: string}|null} draft - The saved draft row, or null.
 * @returns {{app_url: (string|null), draft_url: (string|null), ticket: (string|null)}} The links; null
 *   where there is no app address or no draft.
 */
function previewLinks(base, page, draft) {
  const root = appBase(base);
  const ticket = draft ? previewTicket({ screen_key: page.key, version: draft.version, revision: draft.revision, edits: draft.edits }) : null;
  return {
    app_url: root ? `${root}${page.path}` : null,
    draft_url: root && ticket ? `${root}${page.path}?page_preview=${ticket}` : null,
    ticket,
  };
}

module.exports = { previewTicket, previewLinks, appBase };
