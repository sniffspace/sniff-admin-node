const response = require("../../helpers/response.helper");
const { parseListQuery } = require("../../helpers/pagination.helper");
const helper = require("./access.helper");
const identityAccess = require("../../services/identity-access.service");
/* Lists, exports and pickers stay masked even after the access code, as in myAdmin (owner, 26 Nov 2026);
   a record's own page shows real details. */
const LIST_MASKED = false;

const answer = (res, result) =>
  result.status === "1"
    ? response.success(res, result.message, result.type, result.data, result.code)
    : response.error(res, result.message, result.code, result.type, result.data);

/* Who did it: the session's role (for self-protection) and the masked dtm_user row (for the log). */
const actor = (req) => ({ id: req.admin.id, role: req.admin.role, user: req.adminUser });
const idOf = (req) => Number(req.params.id);
/* CHANGE-2820 - real admin email / surname only after the access code. */
const revealed = (req) => identityAccess.isRevealed(req.adminAuthId);

exports.listRoles = async (req, res) => answer(res, await helper.listRoles());
exports.getRole = async (req, res) => answer(res, await helper.getRole(idOf(req)));
exports.createRole = async (req, res) => answer(res, await helper.createRole(req.validBody, actor(req)));
exports.updateRole = async (req, res) => answer(res, await helper.updateRole(idOf(req), req.validBody, actor(req)));
exports.deleteRole = async (req, res) => answer(res, await helper.deleteRole(idOf(req), actor(req)));

exports.listAdmins = async (req, res) => {
  const q = req.validQuery || {};
  const paging = parseListQuery(q, { sortable: helper.ADMIN_SORTS, defaultSort: "id", defaultOrder: "asc" });
  const result = await helper.listAdmins({ ...paging, search: q.search, role_id: q.role_id, active: q.active, two_fa: q.two_fa, revealed: LIST_MASKED });
  return response.list(res, "Admin users", "admin_list", result);
};
exports.updateAdmin = async (req, res) => answer(res, await helper.updateAdmin(idOf(req), req.validBody, actor(req), revealed(req)));
exports.grantAdmin = async (req, res) => answer(res, await helper.grantAdmin(req.validBody, actor(req), revealed(req)));
exports.revokeAdmin = async (req, res) => answer(res, await helper.revokeAdmin(idOf(req), actor(req)));
exports.signOutEverywhere = async (req, res) => answer(res, await helper.signOutEverywhere(idOf(req), actor(req)));
