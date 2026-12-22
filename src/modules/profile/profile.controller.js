// The admin's own profile - the controller: reads the checked request, calls the helper and
// sends the answer. The row is always the signed-in admin's own (there is no id to choose).
const response = require("../../helpers/response.helper");
const identityAccess = require("../../services/identity-access.service");
const helper = require("./profile.helper");

const answer = (res, r) => (r.status === "1" ? response.success(res, r.message, r.type, r.data) : response.error(res, r.message, r.code, r.type, r.data));
const actor = (req) => ({ id: req.admin.id, role: req.admin.role, user: req.adminUser, authId: req.adminAuthId });
const revealed = (req) => identityAccess.isRevealed(req.adminAuthId);

// GET /
const get = async (req, res) => answer(res, await helper.get(actor(req), revealed(req)));

// PUT /
const save = async (req, res) => answer(res, await helper.save(actor(req), req.validBody, revealed(req)));

module.exports = { get, save };
