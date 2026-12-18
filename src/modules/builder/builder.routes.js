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
// P2.1g: the media library (/media, builder.media.js) - pictures and PDFs for pages, files in S3. builder.view
// reads it; builder.edit uploads and describes; builder.publish hides and shows. The permission is checked
// before the upload is read, and one file of at most 25 MB is held in memory, never written to the disk.
// P2.1b (LG5): a page too large for one request is sent in parts under .../draft/parts (builder.parts.js) and
// saved as one draft, through the same save as PUT draft, only when every part has arrived and matches.
const express = require("express");
const multer = require("multer");
const { requireAdmin, requirePermission } = require("../../middlewares/auth.middleware");
const { validate } = require("../../middlewares/validate.middleware");
const v = require("./builder.validator");
const controller = require("./builder.controller");
const response = require("../../helpers/response.helper");
const { LIMITS: MEDIA_LIMITS } = require("./builder.media");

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

/**
 * @swagger
 * /api/builder/pages:
 *   get:
 *     summary: List block pages by name or address
 *     responses:
 *       200: { description: One page of results and the matching total }
 *   post:
 *     summary: Reserve an address and start an unpublished page
 *     responses:
 *       200: { description: Page key and draft marker }
 *       400: { description: Invalid or reserved address }
 *       409: { description: Address already in use }
 */
router.get("/pages", view, validate(v.pageList, "query"), controller.pageList);
router.post("/pages", edit, validate(v.createPage), controller.createPage);
/** @openapi
 * /api/builder/page/{key}/location:
 *   put:
 *     summary: Move a managed page to the bin or restore its address and revisions (builder.publish)
 *     responses:
 *       200: { description: "The page's location" }
 *       409: { description: "The page or draft has changed" }
 */
const pageSeo = require("../pages/pages.seo");
router.get("/page/:key/seo", view, validate(v.pageKey, "params"), pageSeo.handle(true));
router.put("/page/:key/seo", publish, validate(v.pageKey, "params"), validate(pageSeo.body), pageSeo.handle(true));
/**
 * @openapi
 * /api/builder/page/{key}/publish-check:
 *   post:
 *     summary: Check a page's links and search words before publishing; reads only (builder.view)
 *     parameters:
 *       - { in: path, name: key, required: true, schema: { type: string, maxLength: 100 } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [links]
 *             properties:
 *               links: { type: array, maxItems: 200, items: { type: string, maxLength: 2000 } }
 *     responses:
 *       200: { description: "links (address, problem bin, unpublished or unknown, name) and seo (title, description, same_title)" }
 *       400: { description: The list of links is missing or too long }
 *       401: { description: Sign-in required }
 *       403: { description: Builder view permission required }
 */
router.post("/page/:key/publish-check", view, noStore, validate(v.pageKey, "params"), validate(v.publishCheck), controller.checkBeforePublish);
/**
 * @openapi
 * /api/builder/page/{key}/unpublish:
 *   post:
 *     summary: Switch a custom page to draft using builder.publish access
 *     responses:
 *       200: { description: Existing draft retained or published revision copied into a new draft }
 *       400: { description: Invalid page or version }
 *       401: { description: Sign in required }
 *       403: { description: Publication rights required or protected page }
 *       404: { description: Page not found }
 *       409: { description: Stale revision, page in the bin or schedule pending }
 */
router.post("/page/:key/unpublish", publish, validate(v.pageKey, "params"), validate(v.unpublishPage), controller.unpublishPage);
/**
 * @openapi
 * /api/builder/page/{key}/delete-permanently:
 *   post:
 *     summary: Permanently delete a confirmed custom page and its revisions from Trash
 *     responses:
 *       200: { description: Page removed and shared media retained }
 *       400: { description: Invalid confirmation or version }
 *       401: { description: Sign in required }
 *       403: { description: Publication rights required or protected page }
 *       404: { description: Page not found }
 *       409: { description: Active, changed, scheduled or linked page }
 */
router.post("/page/:key/delete-permanently", publish, validate(v.pageKey, "params"), validate(v.deletePermanently), controller.deletePermanently);
router.put("/page/:key/location",publish,validate(v.pageKey,"params"),validate(v.pageLocation),controller.setPageBin);
/**
 * @openapi
 * /api/builder/canvas-parts:
 *   get:
 *     summary: Load the published header, footer and Saved sections used by an editor canvas
 *     parameters:
 *       - { in: query, name: key, required: true, schema: { type: string, maxLength: 100 } }
 *       - { in: query, name: saved, schema: { type: string }, description: Up to 50 comma-separated Saved section keys }
 *     responses:
 *       200: { description: "The resolved header, footer and Saved sections" }
 *       400: { description: Invalid page or section key }
 *       401: { description: Sign-in required }
 *       403: { description: Builder view permission required }
 * /api/builder/site-menus:
 *   get:
 *     summary: Read the original editable menus from the visitor layout
 *     responses:
 *       200: { description: Header and footer menu groups with their link labels and destinations }
 *       401: { description: Sign-in required }
 *       403: { description: Builder view permission required }
 *       502: { description: The visitor API returned an invalid layout }
 *       503: { description: The visitor API is unavailable }
 */
router.get("/canvas-parts", view, noStore, validate(v.canvasParts, "query"), controller.canvasParts);
router.get("/site-menus", view, noStore, controller.menuDefaults);
router.get("/blocks", view, controller.blockCatalogue);
router.get("/styles", view, controller.styleCatalogue);
router.get("/layout-templates", view, controller.layoutTemplates);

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

const onKind = validate(v.libraryParams, "params");
const onLibrary = validate(v.libraryEntryParams, "params");
/**
 * @swagger
 * /api/builder/library/{kind}:
 *   get:
 *     summary: The components, templates or Saved sections in the library (P2.1f), a page at a time
 *     description: Requires builder.view. kind is component, template or saved_section. page, per_page (10, 25, 50, 100), sort (name - the default, key, state, live_version, updated_date; ends on the id), order (asc - the default, desc), state (active - the default, bin, all), search (the name or the key, taken literally).
 *     responses:
 *       200: { description: "rows (id, kind, key, name, description, state, live_version, draft_version, updated_by, updated_date, in_bin, deleted_date), total, page, per_page, pagination" }
 *       400: { description: A kind, sort or filter that is not valid }
 *   post:
 *     summary: Add one to the library, empty and unpublished (builder.edit)
 *     description: Body name (2 to 50 letters, numbers, spaces, ' and -, starting with a letter) and description (up to 300, no < or >). The key is the name in snake case; it never changes. Its versions are then kept through /api/builder/{kind}/{key}.
 *     responses:
 *       200: { description: "The entry as stored, with warnings: a page's name in the name (never refused)" }
 *       400: { description: A name that is not valid, or one holding the word copy, block or section }
 *       409: { description: The key or the name is already used by another of the kind (in the bin too), or another admin is changing the library }
 * /api/builder/library/{kind}/{key}:
 *   get:
 *     summary: One entry (builder.view)
 *     responses:
 *       200: { description: The entry }
 *       404: { description: No such entry }
 *   put:
 *     summary: Change the name and the description (builder.edit); the name must still give the same key
 *     responses:
 *       200: { description: The entry as stored }
 *       400: { description: A field that is not valid, or a name that gives another key }
 *       404: { description: No such entry }
 *       409: { description: In the bin, the name is taken, or another admin is changing the library }
 * /api/builder/library/{kind}/{key}/used:
 *   get:
 *     summary: Where it is used (builder.view) - for a Saved section, every page and template that shows it now, in an open draft or in a scheduled version
 *     responses:
 *       200: { description: "checked, note, blocking (those not in the bin), used (kind, key, name, in_bin, live, draft, scheduled)" }
 *       404: { description: No such entry }
 * /api/builder/library/{kind}/{key}/bin:
 *   post:
 *     summary: Move it to the bin (builder.publish); its key stays reserved. A second call changes nothing.
 *     responses:
 *       200: { description: The entry }
 *       404: { description: No such entry }
 *       409: { description: A Saved section a page or a template shows (with the list), or another admin is changing the library }
 * /api/builder/library/{kind}/{key}/restore:
 *   post:
 *     summary: Bring it back from the bin (builder.publish). A second call changes nothing.
 */
router.get("/library/:kind", view, onKind, validate(v.libraryList, "query"), controller.libraryList);
router.post("/library/:kind", edit, onKind, validate(v.libraryCreate), controller.libraryAdd);
router.get("/library/:kind/:key", view, onLibrary, controller.libraryOne);
router.put("/library/:kind/:key", edit, onLibrary, validate(v.libraryEntry), controller.libraryChange);
router.get("/library/:kind/:key/used", view, onLibrary, controller.libraryUsed);
router.post("/library/:kind/:key/bin", publish, onLibrary, validate(v.none), controller.libraryBin);
router.post("/library/:kind/:key/restore", publish, onLibrary, validate(v.none), controller.libraryRestore);

const onMedia = validate(v.mediaParams, "params");
const TOO_LARGE = "The file is too large. Pictures can be up to 15 MB and PDFs up to 25 MB.";
const takeOneFile = multer({ storage: multer.memoryStorage(), limits: { fileSize: MEDIA_LIMITS.UPLOAD_BYTES, files: 1, fields: 4, fieldSize: 4096, parts: 6 } }).single("file");
/** Reads the one uploaded file, refusing in plain words a file that is too large or more than one file. */
const oneFile = (req, res, next) =>
  takeOneFile(req, res, (error) => {
    if (!error) return next();
    if (error.code === "LIMIT_FILE_SIZE") return response.error(res, TOO_LARGE, 400, "file");
    if (error.code === "LIMIT_FILE_COUNT" || error.code === "LIMIT_UNEXPECTED_FILE") return response.error(res, "Choose one file at a time.", 400, "file");
    return response.error(res, "That upload could not be read. Choose one file and try again.", 400, "file");
  });
/**
 * @swagger
 * /api/builder/media:
 *   get:
 *     summary: The media library (P2.1g) - pictures and PDFs for pages, a page at a time
 *     description: Requires builder.view. page, per_page (10, 25, 50, 100), sort (uploaded_date - the default, title, file_bytes, width), order (desc by default), search (title or description, literal), state (active - the default, hidden, all), type (picture, pdf).
 *     responses:
 *       200: { description: "rows (id, type, url, key, mime_type, file_bytes, width, height, sizes, alt_text, title, uploaded_by, uploaded_date, hidden, hidden_date), total and pagination" }
 *       400: { description: A sort or filter that is not valid }
 *   post:
 *     summary: Uploads one picture (JPG, PNG, WebP or GIF, up to 15 MB) or PDF (up to 25 MB)
 *     description: Requires builder.edit. multipart/form-data - file, and optional alt_text (up to 255) and title (up to 150). Checked by content; SVG is refused. A picture is turned upright, loses its camera and location data and is stored as WebP copies 320 to 1920 wide under a new name. The same file again answers the library's copy with duplicate true.
 *     responses:
 *       200: { description: "The file as stored (duplicate false) or the library's copy (duplicate true)" }
 *       400: { description: Not an allowed file, damaged, too large, too many pixels, a dangerous name or more than one file }
 *       409: { description: Someone else is changing the media library }
 *       503: { description: Uploads are not set up, or S3 could not store the file (nothing is saved) }
 * /api/builder/media/{id}:
 *   get:
 *     summary: One file of the media library
 *     description: Requires builder.view.
 *     responses:
 *       200: { description: The file }
 *       404: { description: No such file }
 *   put:
 *     summary: Changes a file's description (alt text) and title
 *     description: Requires builder.edit. Body alt_text, title or both; a field left out keeps its value. Plain text, no < or >.
 *     responses:
 *       200: { description: The file as stored }
 *       400: { description: Too long, contains < or >, or nothing sent }
 *       404: { description: No such file }
 * /api/builder/media/{id}/used:
 *   get:
 *     summary: The pages, templates and parts that show a file (live, open draft or scheduled)
 *     description: Requires builder.view. Found by the file's unique id, so any of its copies counts.
 *     responses:
 *       200: { description: "used (kind, key, name, in_bin, live, draft, scheduled) and a note" }
 *       404: { description: No such file }
 * /api/builder/media/{id}/hide:
 *   post:
 *     summary: Hides a file from the media library; its files stay, so pages keep showing it
 *     description: Requires builder.publish. Empty body.
 *     responses:
 *       200: { description: The file, hidden }
 *       404: { description: No such file }
 * /api/builder/media/{id}/show:
 *   post:
 *     summary: Shows a hidden file in the media library again
 *     description: Requires builder.publish. Empty body.
 *     responses:
 *       200: { description: The file, shown }
 *       404: { description: No such file }
 */
router.get("/media", view, validate(v.mediaList, "query"), controller.mediaList);
router.post("/media", edit, oneFile, validate(v.mediaDetails), controller.mediaUpload);
router.get("/media/:id", view, onMedia, controller.mediaOne);
router.put("/media/:id", edit, onMedia, validate(v.mediaChange), controller.mediaChange);
router.get("/media/:id/used", view, onMedia, controller.mediaUsed);
router.post("/media/:id/hide", publish, onMedia, validate(v.none), controller.mediaHide);
router.post("/media/:id/show", publish, onMedia, validate(v.none), controller.mediaShow);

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
