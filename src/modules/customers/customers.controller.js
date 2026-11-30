// Customers - the controller: reads the checked request, calls the helper and
// sends the answer. URLs, permissions and validation are in customers.routes.js.
const response = require("../../helpers/response.helper");
const { parseListQuery } = require("../../helpers/pagination.helper");
const helper = require("./customers.helper");
const { SORTS } = require("./customers.queries");
const edit = require("./customers.edit");
const account = require("./customers.account");
const identityAccess = require("../../services/identity-access.service");
/* Lists, exports and pickers stay masked even after the access code, as in myAdmin (owner, 26 Nov 2026);
   a record's own page shows real details. */
const LIST_MASKED = false;

const answer = (res, r) => (r.status === "1" ? response.success(res, r.message, r.type, r.data) : response.error(res, r.message, r.code, r.type, r.data));
const actor = (req) => ({ id: req.admin.id, role: req.admin.role, user: req.adminUser });
/* CHANGE-2820 - has this session entered an access code? Real contact details
   are shown only then; otherwise every screen shows live's own masked copies. */
const revealed = (req) => identityAccess.isRevealed(req.adminAuthId);

// GET /
const list = async (req, res) => {
  const q = req.validQuery;
  const paging = parseListQuery(q, { sortable: Object.keys(SORTS), defaultSort: "id", defaultOrder: "desc" });
  const result = await helper.list(q, paging, LIST_MASKED);
  return res.status(200).json({
    success: "1",
    message: "Customers",
    type: "customer_list",
    data: {
      rows: result.rows,
      total: result.total,
      page: result.page,
      per_page: result.perPage,
      total_pages: Math.max(1, Math.ceil(result.total / result.perPage)),
      identity_revealed: result.identity_revealed,
      notice: result.notice,
    },
  });
};

// GET /export.csv
const exportCsv = async (req, res) => {
  const prepared = await helper.prepareExport(req.validQuery, LIST_MASKED);
  if (prepared.status !== "1") return answer(res, prepared);
  let closed = false;
  res.on("close", () => {
    closed = true;
  });
  const stamp = new Date().toISOString().slice(0, 10);
  res.status(200);
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="sniffspace-customers-${stamp}.csv"`);
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Export-Rows", String(prepared.data.total));
  try {
    await helper.writeExport(res, prepared, actor(req), () => closed);
  } catch (error) {
    console.error("[customers] export failed midway:", error.message);
    if (!res.writableEnded) res.end();
  }
  return undefined;
};

// POST /bulk
const bulk = async (req, res) =>
  answer(res, await helper.bulk(req.validBody.action, req.validBody.ids, actor(req)));

// GET /:id
const getOne = async (req, res) => answer(res, await helper.getOne(req.validParams.id, revealed(req)));

// PUT /:id
const updateCustomer = async (req, res) =>
  answer(res, await edit.updateCustomer(req.validParams.id, req.validBody, actor(req)));

// PATCH /:id/flags
const setFlags = async (req, res) =>
  answer(res, await helper.setFlags(req.validParams.id, req.validBody, actor(req), revealed(req)));

// GET /:id/messages
const messages = async (req, res) =>
  answer(res, await helper.messages(req.validParams.id, req.validQuery.channel, req.validQuery.before));

// GET /:id/sessions
const sessions = async (req, res) =>
  answer(res, await account.sessions(req.validParams.id));

// POST /:id/sessions/sign-out
const signOut = async (req, res) =>
  answer(res, await account.signOut(req.validParams.id, req.validBody.session_id, actor(req)));

// GET /:id/bank
const showBank = async (req, res) =>
  answer(res, await account.bank(req.validParams.id, actor(req), revealed(req)));


// GET /:id/deletion
const deletionPreview = async (req, res) =>
  answer(res, await helper.deletionPreview(req.validParams.id));

// POST /:id/delete
const deleteCustomer = async (req, res) =>
  answer(res, await helper.deleteCustomer(req.validParams.id, req.validBody.mode, actor(req)));

// POST /:id/restore
const restoreCustomer = async (req, res) =>
  answer(res, await helper.restoreCustomer(req.validParams.id, actor(req)));

const banks = require("./customers.bank");
const requireBankAccess = (req, res, next) => revealed(req) ? next() : response.error(res, "Enter your access code to change bank details.", 403, "identity_locked");
const addBank = async (req, res) => answer(res, await banks.addBank(req.validParams.id, req.validBody, actor(req)));
const updateBank = async (req, res) => answer(res, await banks.updateBank(req.validParams.id, req.validParams.bankId, req.validBody, actor(req)));

module.exports = { requireBankAccess, addBank, updateBank,
  list,
  exportCsv,
  bulk,
  getOne,
  updateCustomer,
  setFlags,
  messages,
  sessions,
  signOut,
  showBank,
  deletionPreview,
  deleteCustomer,
  restoreCustomer,
};
