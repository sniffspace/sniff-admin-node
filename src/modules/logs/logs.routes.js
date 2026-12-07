const express = require("express");
const { requireAdmin, requirePermission } = require("../../middlewares/auth.middleware");
const { validate } = require("../../middlewares/validate.middleware");
const v = require("./logs.validator");
const controller = require("./logs.controller");

const router = express.Router();
router.use(requireAdmin);

/**
 * @swagger
 * /api/logs:
 *   get:
 *     summary: One page of live's site log (dtm_log), newest first
 *     description: >
 *       With no days chosen the whole log is listed. All supplied filters are intersected. Sydney dates are
 *       inclusive. Only existing indexes are used and every statement reads a fixed amount.
 *       A selection with no filter beyond its days returns an exact, live total and numbered pages: ask for
 *       any page by its number. So does any selection whose own index range (one person, or the chosen days)
 *       is small enough to count outright. Anything wider scans a fixed number of keys per request;
 *       the server then sends exact progress, signed next and previous positions, and the final count on completion.
 *       Use the returned pagination, row statuses and key as supplied. While counting is true the total is
 *       still being built: ask again shortly.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: from, description: First Sydney day (YYYY-MM-DD), schema: { type: string } }
 *       - { in: query, name: to, description: Last Sydney day (YYYY-MM-DD), schema: { type: string } }
 *       - { in: query, name: user_id, description: One person's own entries (uses idx_log_user), schema: { type: integer } }
 *       - { in: query, name: log_id, description: One entry by its id, schema: { type: integer } }
 *       - { in: query, name: log_type, description: Exact type, as listed by /api/logs/types, schema: { type: string, maxLength: 120 } }
 *       - { in: query, name: job_id, description: The record number the entry is filed under (a space, dog or booking number - see each row's about), schema: { type: integer } }
 *       - { in: query, name: user_type, schema: { type: string, maxLength: 255 } }
 *       - { in: query, name: search, description: Every word must be found in the summary, type, name or space name; a number (with or without #) also finds the entry, record or person with that number, schema: { type: string, maxLength: 120 } }
 *       - { in: query, name: page, schema: { type: integer, minimum: 1 } }
 *       - { in: query, name: per_page, schema: { type: integer, enum: [10, 25, 50, 100] } }
 *       - { in: query, name: after, description: Signed list position for this selection, schema: { type: string } }
 *       - { in: query, name: sort, schema: { type: string, enum: [created_date, id] } }
 *       - { in: query, name: order, schema: { type: string, enum: [asc, desc] } }
 *     responses:
 *       200: { description: "One page with navigation and labelled row outcomes. Each row carries about (kind, kind_label, label, detail, number, href, hint) - what the entry is about, by name - and who.label / who.href; the answer carries scope (the words that complete Showing ...)." }
 *       400: { description: Invalid filters, or a page past what the log can offset through }
 *       401: { description: Sign-in required }
 *       403: { description: Permission required }
 *       429: { description: The activity log read slots are busy }
 *       503: { description: The read hit its time limit (too_slow), or a numbered page was asked for while the log is still being counted (log_counting, with Retry-After) }
 */
router.get("/", requirePermission("logs.view"), validate(v.list, "query"), controller.list);

/**
 * @swagger
 * /api/logs/types:
 *   get:
 *     summary: The log types present in a window, commonest first
 *     description: Exact suggestions in small selections. Larger selections return clearly labelled sample counts.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: from, schema: { type: string } }
 *       - { in: query, name: to, schema: { type: string } }
 *       - { in: query, name: user_id, schema: { type: integer } }
 *     responses:
 *       200: { description: "The types (rows) and the user types (user_types) with their counts, or a notice saying a smaller range is needed" }
 *       401: { description: Sign-in required }
 *       403: { description: Permission required }
 */
router.get("/types", requirePermission("logs.view"), validate(v.types, "query"), controller.types);

/**
 * @swagger
 * /api/logs/export:
 *   get:
 *     summary: The same entries the list shows, as a CSV file
 *     description: >
 *       Uses the same filter and ordering as the list, and keeps names masked. Pass the list snapshot
 *       or first_cursor as snapshot to use the same upper id. If a part reaches its work budget the last
 *       CSV record contains "# continuation" and a signed token. Supply it as after for the next part.
 *     parameters:
 *       - { in: query, name: snapshot, description: Signed list snapshot for the first download, schema: { type: string } }
 *       - { in: query, name: after, description: Signed export continuation for subsequent parts, schema: { type: string } }
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: A CSV file or resumable part, streamed }
 *       429: { description: An export is already running }
 *       503: { description: The first read exceeded its time limit }
 *       400: { description: Invalid filters }
 *       401: { description: Sign-in required }
 *       403: { description: Permission required }
 */
router.get("/export", requirePermission("logs.view"), validate(v.export, "query"), controller.exportCsv);

/**
 * @swagger
 * /api/logs/{id}:
 *   get:
 *     summary: One log entry in full, by its id
 *     description: The only read that touches the long text columns, and it does so by primary key.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: integer } }
 *       - { in: query, name: part, description: Stored text section from the previous response, schema: { type: integer, minimum: 1, maximum: 65536 } }
 *     responses:
 *       200: { description: "The entry: title, about, who, neighbours (older / newer entry), related (filtered list links) and, once the session has entered its access code, call (method, path, status, outcome, time taken), sections (what was sent, what came back, where it came from, what changed - as labelled rows) and raw (each stored copy as text). stored_notice says why the laid-out view is missing." }
 *       404: { description: No such entry }
 *       401: { description: Sign-in required }
 *       403: { description: Permission required }
 */
router.get("/:id", requirePermission("logs.view"), validate(v.id, "params"), validate(v.detail, "query"), controller.one);

module.exports = router;
