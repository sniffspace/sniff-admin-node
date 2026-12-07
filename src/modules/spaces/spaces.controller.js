// Spaces - the controller: reads the checked request, calls the helper and
// sends the answer. URLs, permissions and validation are in spaces.routes.js.
const response = require("../../helpers/response.helper");
const { parseListQuery } = require("../../helpers/pagination.helper");
const helper = require("./spaces.helper");
const identityAccess = require("../../services/identity-access.service");
const manage = require("./spaces.manage");
const reviews = require("./spaces.reviews");
const history = require("./spaces.history");
const spaceLogs = require("./spaces.logs");
const editing = require("./spaces.edit");
const calendar = require("./calendar/calendar.helper");
const { SORTS } = require("./spaces.queries");
/* Owner, 4 Dec 2026: after the access code lists and pickers show real details too, until the window ends (this
   replaces the 26 Nov rule that kept them masked). An export stays masked: a downloaded file cannot expire. */
const EXPORT_MASKED = false;

const answer = (res, r) => (r.status === "1" ? response.success(res, r.message, r.type, r.data) : response.error(res, r.message, r.code, r.type, r.data));
const actor = (req) => ({ id: req.admin.id, role: req.admin.role, user: req.adminUser });
/* CHANGE-2820 - the host's real surname / email / mobile only after the access code. */
const revealed = (req) => identityAccess.isRevealed(req.adminAuthId);

// GET /
const list = async (req, res) => {
  const q = req.validQuery;
  const paging = parseListQuery(q, { sortable: Object.keys(SORTS), defaultSort: "id", defaultOrder: "desc" });
  const result = await helper.list(q, paging, revealed(req));
  return response.list(res, "Spaces", "space_list", {
    rows: result.rows, total: result.total, page: result.page, perPage: result.perPage,
    identity_revealed: result.identity_revealed, identity_pending: result.identity_pending, notice: result.notice,
  });
};

// GET /export.csv
const exportCsv = async (req, res) => {
  const prepared = await helper.prepareExport(req.validQuery, EXPORT_MASKED);
  if (prepared.status !== "1") return answer(res, prepared);
  let closed = false;
  res.on("close", () => {
    closed = true;
  });
  res.status(200);
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="sniffspace-spaces-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.setHeader("Cache-Control", "no-store");
  try {
    await helper.writeExport(res, prepared, actor(req), () => closed);
  } catch (error) {
    console.error("[spaces] export failed midway:", error.message);
    if (!res.writableEnded) res.end();
  }
  return undefined;
};

// GET /postcode-place
const placeFromPostcode = async (req, res) =>
  answer(res, await editing.placeFromPostcode(req.validQuery.postcode, req.validQuery.suburb));

// GET /map-config
const mapConfig = (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  return response.success(res, 'Address search configuration', 'map_config', { key: String(process.env.GOOGLE_MAPS_WEB_API_KEY || '').trim() });
};

// GET /new
const newData = async (req, res) => answer(res, await editing.newData());

// GET /new/owners
const newOwners = async (req, res) => response.list(res, "Customers", "space_owner_options", await require("../coupons/coupons.helper").options("customers", req.validQuery, revealed(req)));

// POST /
const create = async (req, res) => { const result = await editing.create(req.validBody, actor(req)); return result.status === "1" ? response.success(res, result.message, result.type, result.data, 201) : answer(res, result); };

// POST /new/photos/:ownerId
const uploadNewPhoto = async (req, res) => answer(res, await editing.uploadNewPhoto(req.validParams.ownerId, req.file));

// GET /:id
const getOne = async (req, res) => answer(res, await helper.getOne(req.validParams.id, revealed(req)));

// GET /:id/edit
const editData = async (req, res) => answer(res, await editing.editData(req.validParams.id, revealed(req)));

// PUT /:id
const update = async (req, res) => answer(res, await editing.update(req.validParams.id, req.body, actor(req)));

// POST /:id/photos
const uploadPhoto = async (req, res) => answer(res, await editing.uploadPhoto(req.validParams.id, req.file));

// GET /:id/reviews
const showReviews = async (req, res) =>
  answer(res, await reviews.list(req.validParams.id, req.validQuery));

// PATCH /:id/reviews/:reviewId
const setVisible = async (req, res) =>
  answer(res, await reviews.setVisible(req.validParams.id, req.validParams.reviewId, req.validBody, actor(req)));

// PUT /:id/reviews/:reviewId
const editReview = async (req, res) =>
  answer(res, await reviews.editReview(req.validParams.id, req.validParams.reviewId, req.validBody, actor(req)));

// POST /:id/reviews/:reviewId/delete
const deleteReview = async (req, res) =>
  answer(res, await reviews.deleteReview(req.validParams.id, req.validParams.reviewId, req.validBody, actor(req)));

// GET /logs
const logs = async (req, res) => answer(res, await spaceLogs.list(req.validQuery, revealed(req)));

// GET /:id/history
const showHistory = async (req, res) =>
  answer(res, await history.list(req.validParams.id, req.validQuery, revealed(req)));

// GET /:id/calendar
const showCalendar = async (req, res) => answer(res, req.validQuery.view ? await calendar.view(req.validParams.id, req.validQuery) : await calendar.get(req.validParams.id));

const calendarBlocks = async (req, res) => answer(res, await calendar.view(req.validParams.id, { ...req.validQuery, view: 'blocks' }, req.validBody));

// GET /:id/calendar/bookings
const calendarBookings = async (req, res) =>
  answer(res, await require("./calendar/calendar.bookings").list(req.validParams.id, req.validQuery, revealed(req)));

// GET /:id/calendar/month
const calendarMonth = async (req, res) =>
  answer(res, await calendar.view(req.validParams.id, { view: 'month', month: req.validQuery.month }));

// PUT /:id/calendar
const saveCalendar = async (req, res) => answer(res, await calendar.save(req.validParams.id, req.body, actor(req)));

// PATCH /:id/status
const setActive = async (req, res) =>
  answer(res, await manage.setActive(req.validParams.id, req.validBody.active, actor(req)));

// GET /:id/deletion
const deletionPreview = async (req, res) => answer(res, await manage.deletionPreview(req.validParams.id));

// POST /:id/delete
const deleteSpace = async (req, res) =>
  answer(res, await manage.deleteSpace(req.validParams.id, req.validBody.confirm, actor(req)));

module.exports = {
  list,
  exportCsv,
  placeFromPostcode,
  mapConfig,
  newData,
  newOwners,
  create,
  uploadNewPhoto,
  getOne,
  editData,
  update,
  uploadPhoto,
  showReviews,
  setVisible,
  editReview,
  deleteReview,
  showHistory,
  logs,
  showCalendar,
  calendarBookings,
  calendarBlocks,
  calendarMonth,
  saveCalendar,
  setActive,
  deletionPreview,
  deleteSpace,
};
