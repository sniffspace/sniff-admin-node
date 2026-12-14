// Page manager - the controller: reads the checked request, calls the helper and sends the answer.
// URLs, permissions and validation are in pages.routes.js.
const response = require("../../helpers/response.helper");
const { parseListQuery } = require("../../helpers/pagination.helper");
const { SORTS } = require("./pages.list");
const helper = require("./pages.helper");

const answer = (res, r) => (r.status === "1" ? response.success(res, r.message, r.type, r.data) : response.error(res, r.message, r.code, r.type, r.data));
const actor = (req) => ({ id: req.admin.id, user: req.adminUser });

// GET /
const list = async (req, res) => {
  const paging = parseListQuery(req.validQuery, { sortable: SORTS, defaultSort: "position", defaultOrder: "asc" });
  return answer(res, await helper.list(req.validQuery, paging, {includeBlocks:req.admin.permissions?.includes("builder.view")}));
};
// GET /:key
const one = async (req, res) => answer(res, await helper.one(req.validParams.key));
// PUT /:key/draft
const saveDraft = async (req, res) => answer(res, await helper.saveDraft(req.validParams.key, req.validBody, actor(req)));
// POST /:key/publish
const publish = async (req, res) => answer(res, await helper.publish(req.validParams.key, req.validBody.draft_token, actor(req)));
// POST /:key/discard
const discard = async (req, res) => answer(res, await helper.discard(req.validParams.key, req.validBody.draft_token, actor(req)));
// POST /:key/restore
const restore = async (req, res) => answer(res, await helper.restore(req.validParams.key, req.validBody, actor(req)));
// POST /:key/picture
const picture = async (req, res) => answer(res, await helper.picture(req.validParams.key, req.validBody.path, req.file, actor(req)));

module.exports = { list, one, saveDraft, publish, discard, restore, picture };
