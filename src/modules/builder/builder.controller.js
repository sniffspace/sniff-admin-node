// Page builder - the controller: reads the checked request, calls the version engine and sends the
// answer. URLs, permissions and validation are in builder.routes.js.
const response = require("../../helpers/response.helper");
const { parseListQuery } = require("../../helpers/pagination.helper");
const versions = require("./builder.versions");
const parts = require("./builder.parts");
const preview = require("./builder.preview");
const redirects = require("./builder.redirects");
const library = require("./builder.library");
const pages = require("./builder.pages");
const media = require("./builder.media");
const { checkBlocks, editorBlocks } = require("./builder.blocks");
const { checkWords } = require("./builder.words");
const { checkOptions } = require("./builder.config");
const { publishCheck: checkPublication } = require("./builder.publishCheck");
const { appBase } = require("../pages/pages.preview");

/* What each kind of entry holds (design section 9.2). */
const CONTENT_TYPE = Object.freeze({ page: "blocks", shared_part: "blocks", saved_section: "blocks", template: "blocks", component: "definition", screen_words: "words" });

const answer = (res, r) => (r.status === "1" ? response.success(res, r.message, r.type, r.data) : response.error(res, r.message, r.code, r.type, r.data));
const actor = (req) => ({ id: req.admin.id, user: req.adminUser });
const createPage = async (req, res) => answer(res, await versions.createPage(req.validBody, actor(req)));
const canvasParts = async (req, res) => response.success(res, "Page design fetched.", "builder_canvas", await require("./builder.canvas").resolve(req.validQuery.key, [...new Set((req.validQuery.saved || "").split(",").filter(Boolean))]));
const menuDefaults = async (req, res) => {
  const source = await require("../pages/pages.helper").readScreen({ key: "layout" });
  if (source.failure) return answer(res, source.failure);
  return response.success(res, "Site menus fetched.", "builder_menus", { footer_settings: require("./builder.navigation").footerDefaults(source.screen), notice: source.screen.top_bar ?? { enabled: false, text: "", link_text: "", url: "" }, site_header: require("./builder.navigation").menusOf(source.screen, "site_header"), site_footer: require("./builder.navigation").menusOf(source.screen, "site_footer") });
};
const blockCatalogue = (_req, res) => response.success(res, "Block settings fetched.", "builder_blocks", editorBlocks);
const layoutTemplates = (_req, res) => response.success(res, "Page templates fetched.", "builder_templates", require("./builder.templates").catalogue);
const styleCatalogue = (_req, res) => response.success(res, "Style options fetched.", "builder_styles", require("./builder.styles"));
const pageList = async (req, res) => {
  const paging = parseListQuery(req.validQuery, { sortable: Object.keys(pages.SORTS), defaultSort: "name", defaultOrder: "asc" });
  return response.list(res, "Pages", "builder_pages", await pages.list(req.validQuery, paging));
};
/**
 * The 400 answer for blocks that did not pass, with every problem and its place.
 *
 * @param {{errors: Array<{path: string, code: string, message: string}>, more: boolean}} checked - From checkBlocks().
 * @returns {object} The answer; `field` is the first problem's place, as every validation answer names one.
 */
const blocksRefused = (checked) => ({ status: "0", code: 400, type: "blocks_invalid", message: checked.errors[0].message, data: { field: checked.errors[0].path, errors: checked.errors, more: checked.more } });
/**
 * The 400 answer for a screen's words that did not pass (P2.3c), in the same shape as blocksRefused.
 *
 * @param {{errors: Array<{path: string, code: string, message: string}>, more: boolean}} checked - From checkWords().
 * @returns {object} The answer.
 */
const wordsRefused = (checked) => ({ ...blocksRefused(checked), type: "words_invalid" });
/**
 * Where a Saved section may be shown: on a page or a template, never inside another shared entry.
 *
 * @param {{kind: string}} entry - The entry.
 * @returns {{savedSections: boolean}} The option for checkBlocks().
 */
const placing = (entry) => ({ savedSections: entry.kind === "page" || entry.kind === "template" || (entry.kind === "shared_part" && require("./builder.navigation").partKeys.has(entry.key)), sitePart: entry.kind === "shared_part" && require("./builder.navigation").partKeys.has(entry.key) ? entry.key : null });
/**
 * What publish and schedule run on the stored draft: the full check, required fields included.
 * Blocks and a screen's words (P2.3c) are checked here; a component's definition gets its own check
 * in Phase 5.
 *
 * @param {{contentType: string}} entry - The entry.
 * @returns {(((stored: object) => (object|null))|undefined)} The check, or nothing for other content.
 */
const publishCheck = (entry) => {
  if (entry.contentType === "blocks") {
    return (stored) => {
      const checked = checkBlocks(stored, { ...checkOptions(), ...placing(entry), mode: "publish" });
      return checked.ok ? null : blocksRefused(checked);
    };
  }
  if (entry.contentType === "words") {
    return (stored) => {
      const checked = checkWords(stored, { mode: "publish" });
      return checked.ok ? null : wordsRefused(checked);
    };
  }
  return undefined;
};
/**
 * The entry a request is about. The name and address matter only when a save makes the entry.
 *
 * @param {object} req - The request, after validation.
 * @returns {{kind: string, key: string, name: string, slug: string, contentType: string}} The entry.
 */
const entryOf = (req) => {
  const { kind, key } = req.validParams;
  const body = req.validBody || {};
  return { kind, key, name: body.name || key, slug: kind === "page" ? body.slug || "" : "", contentType: CONTENT_TYPE[kind] };
};

// GET /:kind/:key
const open = async (req, res) => {
  const result = await versions.open(entryOf(req), actor(req));
  const sitePart = placing(entryOf(req)).sitePart;
  if (result.status === "1" && result.data?.content_type === "blocks" && (["page", "saved_section", "template"].includes(req.validParams.kind) || sitePart)) {
    const root = appBase(process.env.FRONTEND_BASE_URL);
    return answer(res, { ...result, data: { ...result.data, picture_base: require("../pages/pages.helper").pictureBase(), public_url: root && result.data.address && (sitePart || req.validParams.kind === "page") ? root + result.data.address : null, editor_frame_url: root ? `${root}/builder-preview?page_frame=1` : null } });
  }
  return answer(res, result);
};
// GET /:kind/:key/versions
const history = async (req, res) => {
  const { page, perPage } = parseListQuery(req.validQuery);
  return answer(res, await versions.history(entryOf(req), { page, perPage }));
};
// GET /:kind/:key/live-at
const liveAt = async (req, res) => answer(res, await versions.liveAt(entryOf(req), req.validQuery.at));
/**
 * Checks a draft and hands it to the version engine: the one draft save, whether the page came in one
 * request (PUT draft) or in parts (P2.1b).
 *
 * @param {{kind: string, key: string, name: string, slug: string, contentType: string}} entry - The entry.
 * @param {{draft_token: string, note: string, content: object}} body - What to save.
 * @param {{id: number, user: object}} who - The admin.
 * @returns {Promise<object>} The engine's answer, or the check's refusal.
 */
const saveChecked = async (entry, { draft_token, note, content }, who) => {
  if (entry.contentType === "words") {
    // Stored as sent once it passes: nothing in a screen's words is cleaned, only refused and said.
    const checked = checkWords(content, { mode: "draft" });
    if (!checked.ok) return wordsRefused(checked);
  }
  if (entry.contentType !== "blocks") return versions.saveDraft(entry, { draft_token, note, content }, who);
  // A draft may be unfinished, but never unsafe: what is stored is the cleaned copy.
  const checked = checkBlocks(content, { ...checkOptions(), ...placing(entry), mode: "draft" });
  if (!checked.ok) return blocksRefused(checked);
  const saved = await versions.saveDraft(entry, { draft_token, note, content: checked.content }, who);
  return saved.status === "1" ? { ...saved, data: { ...saved.data, cleaned: checked.cleaned } } : saved;
};
/**
 * The admin and entry a save sent in parts belongs to.
 *
 * @param {object} req - The request, after validation.
 * @returns {{adminId: number, kind: string, key: string}} The owner.
 */
const ownerOf = (req) => ({ adminId: req.admin.id, kind: req.validParams.kind, key: req.validParams.key });

// GET /:kind/:key/versions/:version
const oneVersion = async (req, res) => answer(res, await versions.readVersion(entryOf(req), req.validParams.version));
// GET /:kind/:key/compare
const compare = async (req, res) => answer(res, await versions.compare(entryOf(req), req.validQuery.from, req.validQuery.to));
// POST /:kind/:key/preview
const makePreview = async (req, res) => answer(res, await preview.create(entryOf(req), actor(req)));
// DELETE /:kind/:key/preview
const endPreviews = async (req, res) => answer(res, await preview.revoke(entryOf(req), actor(req)));
// POST /page/:key/publish-check
const checkBeforePublish = async (req, res) => answer(res, await checkPublication(req.validParams.key, req.validBody.links));
// PUT /:kind/:key/draft
const saveDraft = async (req, res) => {
  const { draft_token, note, content } = req.validBody;
  return answer(res, await saveChecked(entryOf(req), { draft_token, note, content }, actor(req)));
};
// POST /:kind/:key/draft/parts
const startParts = async (req, res) => answer(res, await parts.start(ownerOf(req), req.validBody));
// GET /:kind/:key/draft/parts/:upload
const partsStatus = async (req, res) => answer(res, await parts.status(ownerOf(req), req.validParams.upload));
// PUT /:kind/:key/draft/parts/:upload/:index
const receivePart = async (req, res) => answer(res, await parts.receive(ownerOf(req), req.validParams.upload, req.validParams.index, req.validBody.text));
// POST /:kind/:key/draft/parts/:upload/finish
const finishParts = async (req, res) => {
  const entry = entryOf(req);
  const { draft_token, note } = req.validBody;
  return answer(res, await parts.finish(ownerOf(req), req.validParams.upload, (content) => saveChecked(entry, { draft_token, note, content }, actor(req))));
};
// DELETE /:kind/:key/draft/parts/:upload
const cancelParts = async (req, res) => answer(res, await parts.cancel(ownerOf(req), req.validParams.upload));
// POST /:kind/:key/discard
const discard = async (req, res) => answer(res, await versions.discard(entryOf(req), req.validBody.draft_token, actor(req)));
// POST /:kind/:key/restore
const restore = async (req, res) => answer(res, await versions.restore(entryOf(req), req.validBody, actor(req)));
// POST /:kind/:key/editing
const markEditing = async (req, res) => answer(res, await versions.markEditing(entryOf(req), actor(req)));
// DELETE /:kind/:key/editing
const stopEditing = async (req, res) => answer(res, await versions.stopEditing(entryOf(req), actor(req)));
// POST /:kind/:key/publish
const publish = async (req, res) => {
  const entry = entryOf(req);
  return answer(res, await versions.publish(entry, req.validBody.draft_token, actor(req), { check: publishCheck(entry) }));
};
// POST /:kind/:key/schedule
const schedule = async (req, res) => {
  const entry = entryOf(req);
  return answer(res, await versions.schedule(entry, req.validBody, actor(req), { check: publishCheck(entry) }));
};
// POST /:kind/:key/schedule/cancel
const cancelSchedule = async (req, res) => answer(res, await versions.cancelSchedule(entryOf(req), req.validBody.version, actor(req)));

/* P2.1e: redirects - a list sorted and filtered on the server, one, and add, change, bin and restore. */
const redirectList = async (req, res) => {
  const paging = parseListQuery(req.validQuery, { sortable: Object.keys(redirects.SORTS), defaultSort: "created_date", defaultOrder: "desc" });
  return response.list(res, "Redirects", "builder_redirects", await redirects.list(req.validQuery, paging));
};
const redirectOne = async (req, res) => answer(res, await redirects.one(req.validParams.id));
const redirectAdd = async (req, res) => answer(res, await redirects.add(req.validBody, actor(req)));
const redirectChange = async (req, res) => answer(res, await redirects.change(req.validParams.id, req.validBody, actor(req)));
const redirectBin = async (req, res) => answer(res, await redirects.bin(req.validParams.id, actor(req)));
const redirectRestore = async (req, res) => answer(res, await redirects.restore(req.validParams.id, actor(req)));

/* P2.1f: the library of components, templates and Saved sections. */
const libraryList = async (req, res) => {
  const paging = parseListQuery(req.validQuery, { sortable: Object.keys(library.SORTS), defaultSort: "name", defaultOrder: "asc" });
  return response.list(res, "Library", "builder_library", await library.list(req.validParams.kind, req.validQuery, paging));
};
const libraryOne = async (req, res) => answer(res, await library.one(req.validParams.kind, req.validParams.key));
const libraryAdd = async (req, res) => answer(res, await library.add(req.validParams.kind, req.validBody, actor(req)));
const libraryChange = async (req, res) => answer(res, await library.change(req.validParams.kind, req.validParams.key, req.validBody, actor(req)));
const libraryUsed = async (req, res) => answer(res, await library.whereUsed(req.validParams.kind, req.validParams.key));
const libraryBin = async (req, res) => answer(res, await library.bin(req.validParams.kind, req.validParams.key, actor(req)));
const libraryRestore = async (req, res) => answer(res, await library.restore(req.validParams.kind, req.validParams.key, actor(req)));

/* P2.1g: the media library - pictures and PDFs for pages, files in S3 (builder.media.js). */
const mediaList = async (req, res) => {
  const paging = parseListQuery(req.validQuery, { sortable: Object.keys(media.SORTS), defaultSort: "uploaded_date", defaultOrder: "desc" });
  return response.list(res, "Media library", "builder_media_library", await media.list(req.validQuery, paging));
};
const mediaOne = async (req, res) => answer(res, await media.one(req.validParams.id));
const mediaUpload = async (req, res) => answer(res, await media.upload(req.file, req.validBody, actor(req)));
const mediaChange = async (req, res) => answer(res, await media.change(req.validParams.id, req.validBody, actor(req)));
const mediaUsed = async (req, res) => answer(res, await media.whereUsed(req.validParams.id));
const mediaHide = async (req, res) => answer(res, await media.hide(req.validParams.id, actor(req)));
const mediaShow = async (req, res) => answer(res, await media.show(req.validParams.id, actor(req)));

/**
 * Withdraws the confirmed live version without losing a newer draft.
 *
 * @param {object} req - Authenticated publication request.
 * @param {object} res - Admin API response.
 * @returns {Promise<object>} The resulting draft or conflict.
 */
const unpublishPage = async (req, res) => answer(res, await versions.unpublishPage(req.validParams.key, req.validBody, actor(req)));
const setPageBin=async(req,res)=>answer(res,await versions.setPageBin(req.validParams.key,req.validBody,actor(req)));
/**
 * Applies a confirmed permanent deletion to a single page in Trash.
 *
 * @param {object} req - Authorised page and confirmation.
 * @param {object} res - Admin API response.
 * @returns {Promise<object>} Standard admin response.
 */
const deletePermanently = async (req, res) => answer(res, await versions.deletePermanently(req.validParams.key, req.validBody, actor(req)));

module.exports = { deletePermanently, unpublishPage, checkBeforePublish, setPageBin,canvasParts, menuDefaults, blockCatalogue, styleCatalogue, layoutTemplates, pageList, createPage, mediaList, mediaOne, mediaUpload, mediaChange, mediaUsed, mediaHide, mediaShow, libraryList, libraryOne, libraryAdd, libraryChange, libraryUsed, libraryBin, libraryRestore, redirectList, redirectOne, redirectAdd, redirectChange, redirectBin, redirectRestore, open, history, liveAt, oneVersion, compare, makePreview, endPreviews, saveDraft, startParts, partsStatus, receivePart, finishParts, cancelParts, discard, restore, markEditing, stopEditing, publish, schedule, cancelSchedule };
