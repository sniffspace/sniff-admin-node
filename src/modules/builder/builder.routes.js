// Page builder (owner, 9 Dec 2026): versions of a page, a header or footer, a Saved section, a
// template, a component or a screen's words - /api/builder/:kind/:key.
// builder.view to read; builder.edit to save, discard or restore a draft and to say "I am editing";
// builder.publish to publish, schedule and cancel a schedule (decision D8: administrators only, at
// first). Content made of blocks is checked by builder.blocks.js: on every save (a draft may be
// unfinished, never unsafe) and in full before it is published or scheduled. Nothing the app shows
// reads these rows until a page is switched over (serve_from_builder).
// P2.1c: one version whole (.../versions/:version, any state) and two versions compared (.../compare?from=&to=),
// both builder.view: which blocks were added, removed, changed and moved (builder.compare.js).
// P2.1d: a preview link to a page's open draft (.../preview, builder.view): random, 60 minutes, one page and
// one admin, only its SHA-256 kept (builder.preview.js, table dtm_page_preview). Its answers are never stored.
// P2.1e: redirects (/redirects, builder.redirects.js) - old addresses that forward to a page or another address.
// builder.view reads them; every change needs builder.publish, because sniff-node follows a redirect as soon as it
// is saved. They are declared before /:kind/:key, so /redirects/:id/restore is never read as a page's restore.
// P2.1b (LG5): a page too large for one request is sent in parts under .../draft/parts (builder.parts.js) and
// saved as one draft, through the same save as PUT draft, only when every part has arrived and matches.
const express = require("express");
const { requireAdmin, requirePermission } = require("../../middlewares/auth.middleware");
const { validate } = require("../../middlewares/validate.middleware");
const v = require("./builder.validator");
const controller = require("./builder.controller");

const router = express.Router();
router.use(requireAdmin);
const entry = "/:kind/:key";
const on = validate(v.entry, "params");
const onUpload = validate(v.uploadParams, "params");
const onPart = validate(v.partParams, "params");
const onPreview = validate(v.previewParams, "params");
/* A preview answer can carry a ticket: no browser or proxy may keep it, the refusals included. */
const noStore = (req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
};
const view = requirePermission("builder.view");
const edit = requirePermission("builder.edit");
const publish = requirePermission("builder.publish");

const onRedirect = validate(v.redirectParams, "params");
/**
 * @swagger
 * /api/builder/redirects:
 *   get:
 *     summary: Old addresses that forward somewhere (P2.1e), a page at a time
 *     description: Requires builder.view. page, per_page (10, 25, 50, 100), sort (id, from_path, to, status_code, created_from, created_date; ends on the id), order, state (active - the default, bin, all), status_code (301, 302), created_from (manual, automatic, imported) and search (old address, address, page name or address; taken literally).
 *     responses:
 *       200: { description: rows, total, page, per_page and the paging facts }
 *       400: { description: A filter, sort or page that is not valid }
 *       401: { description: Sign-in required }
 *       403: { description: Page builder access required }
 *   post:
 *     summary: Add a redirect (live at once)
 *     description: Requires builder.publish. Body from_path (the old address, starting with one /), to_page (a page's key) or to_path (a site address or an https link), status_code (301 or 302, 301 when not sent).
 *     responses:
 *       200: { description: The redirect as stored }
 *       400: { description: A field that is not valid, a page that is missing or in the bin, or a redirect to its own address }
 *       409: { description: The old address is in use, in the bin or a page's; a chain or a loop; or another admin is saving a redirect }
 * /api/builder/redirects/{id}:
 *   get:
 *     summary: One redirect (builder.view)
 *     responses:
 *       200: { description: The redirect }
 *       404: { description: No such redirect }
 *   put:
 *     summary: Change a redirect (builder.publish); the same body and checks as adding
 *     responses:
 *       200: { description: The redirect as stored }
 *       404: { description: No such redirect }
 *       409: { description: In the bin, or refused as when adding }
 * /api/builder/redirects/{id}/bin:
 *   post:
 *     summary: Move a redirect to the bin (builder.publish); its old address stays reserved. A second call changes nothing.
 * /api/builder/redirects/{id}/restore:
 *   post:
 *     summary: Bring a redirect back (builder.publish), checked again first. A second call changes nothing.
 */
router.get("/redirects", view, validate(v.redirectList, "query"), controller.redirectList);
router.get("/redirects/:id", view, onRedirect, controller.redirectOne);
router.post("/redirects", publish, validate(v.redirect), controller.redirectAdd);
router.put("/redirects/:id", publish, onRedirect, validate(v.redirect), controller.redirectChange);
router.post("/redirects/:id/bin", publish, onRedirect, validate(v.none), controller.redirectBin);
router.post("/redirects/:id/restore", publish, onRedirect, validate(v.none), controller.redirectRestore);

router.get(entry, view, on, controller.open);
router.get(`${entry}/versions`, view, on, validate(v.versions, "query"), controller.history);
router.get(`${entry}/live-at`, view, on, validate(v.liveAt, "query"), controller.liveAt);
router.get(`${entry}/versions/:version`, view, validate(v.versionParams, "params"), controller.oneVersion);
router.get(`${entry}/compare`, view, on, validate(v.compare, "query"), controller.compare);
/**
 * @swagger
 * /api/builder/page/{key}/preview:
 *   post:
 *     summary: Make a preview link to a page's open draft (P2.1d)
 *     description: Requires builder.view and no body. Answers a random 43-character ticket once (only its SHA-256 is kept), when it ends (60 minutes, UTC) and the app address with ?builder_preview=. An admin keeps at most 5 working links a page. Never cached.
 *     responses:
 *       200: { description: The ticket, expires_at, minutes and app_url (null without a proper app address) }
 *       400: { description: Not a page, a name that is not valid, or a body field }
 *       401: { description: Sign-in required }
 *       403: { description: Page builder access required }
 *       404: { description: No such page }
 *       409: { description: The Page manager still keeps the page, or it has no draft }
 *   delete:
 *     summary: End every preview link the signed-in admin made for the page
 *     responses:
 *       200: { description: How many links ended }
 *       400: { description: Not a page, or a name that is not valid }
 *       401: { description: Sign-in required }
 *       403: { description: Page builder access required }
 *       404: { description: No such page }
 */
router.post(`${entry}/preview`, view, noStore, onPreview, validate(v.none), controller.makePreview);
router.delete(`${entry}/preview`, view, noStore, onPreview, controller.endPreviews);
router.put(`${entry}/draft`, edit, on, validate(v.draft), controller.saveDraft);
router.post(`${entry}/draft/parts`, edit, on, validate(v.partsStart), controller.startParts);
router.get(`${entry}/draft/parts/:upload`, edit, onUpload, controller.partsStatus);
router.put(`${entry}/draft/parts/:upload/:index`, edit, onPart, validate(v.part), controller.receivePart);
router.post(`${entry}/draft/parts/:upload/finish`, edit, onUpload, validate(v.finish), controller.finishParts);
router.delete(`${entry}/draft/parts/:upload`, edit, onUpload, controller.cancelParts);
router.post(`${entry}/discard`, edit, on, validate(v.token), controller.discard);
router.post(`${entry}/restore`, edit, on, validate(v.restore), controller.restore);
router.post(`${entry}/editing`, edit, on, validate(v.none), controller.markEditing);
router.delete(`${entry}/editing`, edit, on, controller.stopEditing);
router.post(`${entry}/publish`, publish, on, validate(v.token), controller.publish);
router.post(`${entry}/schedule`, publish, on, validate(v.schedule), controller.schedule);
router.post(`${entry}/schedule/cancel`, publish, on, validate(v.cancel), controller.cancelSchedule);

module.exports = router;
