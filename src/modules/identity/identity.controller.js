// Identity access code - the controller: reads the checked request, calls the helper and
// sends the answer. URLs, permissions and validation are in identity.routes.js.
const response = require("../../helpers/response.helper");
const helper = require("./identity.helper");

const answer = (res, r) => (r.status === "1" ? response.success(res, r.message, r.type, r.data) : response.error(res, r.message, r.code, r.type, r.data));
/** Who is asking: the session, not anything the request body says. */
const actor = (req) => ({ id: req.admin.id, authId: req.adminAuthId, user: req.adminUser });

// GET /
const current = async (req, res) => answer(res, await helper.current(actor(req)));

// POST /start
const start = async (req, res) => answer(res, await helper.start(actor(req)));

// POST /verify
const verify = async (req, res) => answer(res, await helper.verify(req.validBody, actor(req)));

// POST /resend
const resend = async (req, res) => answer(res, await helper.resend(req.validBody, actor(req)));

// POST /close
const close = async (req, res) => answer(res, await helper.close(actor(req)));

module.exports = {
  current,
  start,
  verify,
  resend,
  close,
};
