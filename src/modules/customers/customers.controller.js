// Customers - the controller: reads the checked request, calls the helper and
// sends the answer. URLs, permissions and validation are in customers.routes.js.
const response = require("../../helpers/response.helper");
const { parseListQuery } = require("../../helpers/pagination.helper");
const helper = require("./customers.helper");
const { SORTS } = require("./customers.queries");
const overview = require("./customers.overview");
const { outOfTime } = require("../logs/logs.queries");
const edit = require("./customers.edit");
const create = require("./customers.create");
const account = require("./customers.account");
const identityAccess = require("../../services/identity-access.service");
/* Owner, 4 Dec 2026: after the access code lists and pickers show real details too, until the window ends (this
   replaces the 26 Nov rule that kept them masked). An export stays masked: a downloaded file cannot expire. */
const EXPORT_MASKED = false;

const answer = (res, r) => (r.status === "1" ? response.success(res, r.message, r.type, r.data) : response.error(res, r.message, r.code, r.type, r.data));
const actor = (req) => ({ id: req.admin.id, role: req.admin.role, user: req.adminUser });
/* CHANGE-2820 - has this session entered an access code? Real contact details
   are shown only then; otherwise every screen shows live's own masked copies. */
const revealed = (req) => identityAccess.isRevealed(req.adminAuthId);

/**
 * Identifies the signed-in administrator creating the customer.
 *
 * @param {object} req - Authenticated Express request.
 * @returns {object} Trusted identity, permissions and current session.
 */
function creatingAdmin(req) {
  return { id: req.admin.id, authId: req.adminAuthId, permissions: req.admin.permissions, user: req.adminUser };
}

/**
 * Loads form rules without reading any customer's identity.
 *
 * @param {object} req - Authorised request.
 * @param {object} res - Express response.
 * @returns {object} The public profile rules.
 */
function createOptions(req, res) {
  return response.success(res, "Customer form options", "customer_create_options", create.options);
}

/**
 * Creates a customer with a pending first sign-in.
 *
 * @param {object} req - Validated profile and authenticated session.
 * @param {object} res - Express response.
 * @returns {Promise<object>} New customer identifier or a safe failure.
 */
async function createCustomer(req, res) {
  res.set("Cache-Control", "private, no-store");
  return answer(res, await create.createCustomer(req.validBody, creatingAdmin(req)));
}

/**
 * Converts only confirmed database time limits into a retryable response.
 *
 * @param {Function} handler - A customer list, export or upcoming read.
 * @returns {Function} The same handler with controlled timeout reporting.
 */
function timedRead(handler) {
  return async (req, res) => {
    try {
      return await handler(req, res);
    } catch (error) {
      if (!outOfTime(error) && error.name !== "SequelizeConnectionAcquireTimeoutError") throw error;
      return response.error(res, "The customer search took too long. Please narrow your filters or try again.", 503, "too_slow");
    }
  };
}

// GET /
const list = async (req, res) => {
  const q = req.validQuery;
  const access = overview.capabilities(req.admin.permissions);
  if (overview.restricted(q, access)) return response.error(res, "Your role cannot use this filter or sort.", 403, "permission");
  const paging = parseListQuery(q, { sortable: Object.keys(SORTS), defaultSort: "id", defaultOrder: "desc" });
  const result = await helper.list(q, paging, revealed(req), q.overview ? access : null);
  return response.list(res, "Customers", "customer_list", result);
};

/**
 * Returns the requested page of confirmed visits for this guest or host.
 *
 * @param {object} req - The validated admin request.
 * @param {object} res - The Express response.
 * @returns {Promise<object>} The standard API envelope.
 */
const upcoming = async (req, res) => answer(res, await helper.upcoming(req.validParams.id, req.validQuery));

// GET /export.csv
const exportCsv = async (req, res) => {
  if (overview.restricted(req.validQuery, overview.capabilities(req.admin.permissions))) {
    return response.error(res, "Your role cannot use this filter or sort.", 403, "permission");
  }
  const prepared = await helper.prepareExport(req.validQuery, EXPORT_MASKED);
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
    if (!res.headersSent) throw error;
    if (!res.writableEnded) res.end('\r\n"Export incomplete. Please narrow your filters or try again."\r\n');
  }
  return undefined;
};

// POST /bulk
const bulk = async (req, res) =>
  answer(res, await helper.bulk(req.validBody.action, req.validBody.ids, actor(req)));

// GET /:id
const getOne = async (req, res) => answer(res, await helper.getOne(req.validParams.id, revealed(req), overview.capabilities(req.admin.permissions).finance));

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
  answer(res, await helper.deletionPreview(req.validParams.id, revealed(req)));

// POST /:id/delete
const deleteCustomer = async (req, res) =>
  answer(res, await helper.deleteCustomer(req.validParams.id, req.validBody.mode, actor(req), revealed(req)));

// POST /:id/restore
const restoreCustomer = async (req, res) =>
  answer(res, await helper.restoreCustomer(req.validParams.id, actor(req)));

const banks = require("./customers.bank");
const requireBankAccess = (req, res, next) => revealed(req) ? next() : response.error(res, "Enter your access code to change bank details.", 403, "identity_locked");
const addBank = async (req, res) => answer(res, await banks.addBank(req.validParams.id, req.validBody, actor(req)));
const updateBank = async (req, res) => answer(res, await banks.updateBank(req.validParams.id, req.validParams.bankId, req.validBody, actor(req)));

module.exports = { requireBankAccess, addBank, updateBank,
  createOptions,
  createCustomer,
  list: timedRead(list),
  upcoming: timedRead(upcoming),
  exportCsv: timedRead(exportCsv),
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
