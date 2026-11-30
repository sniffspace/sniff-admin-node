// Media - the controller: reads the checked request, calls the helper and sends the answer.
// URLs, permissions and validation are in media.routes.js.
const response = require("../../helpers/response.helper");
const { parseListQuery } = require("../../helpers/pagination.helper");
const helper = require("./media.helper");

const answer = (res, r) => (r.status === "1" ? response.success(res, r.message, r.type, r.data) : response.error(res, r.message, r.code, r.type, r.data));
const actor = (req) => ({ id: req.admin.id, user: req.adminUser });

// GET /
const list = async (req, res) => {
  const paging = parseListQuery(req.validQuery, { sortable: Object.keys(helper.SORTS), defaultSort: "id", defaultOrder: "desc" });
  const result = await helper.list(req.validQuery, paging);
  return response.success(res, "Media items", "media_list", { rows: result.rows, total: result.total, page: result.page, per_page: result.perPage, total_pages: Math.max(1, Math.ceil(result.total / result.perPage)) });
};
// GET /:id
const one = async (req, res) => answer(res, await helper.one(req.validParams.id));
// POST /
const create = async (req, res) => answer(res, await helper.create(req.validBody, actor(req)));
// PUT /:id
const update = async (req, res) => answer(res, await helper.update(req.validParams.id, req.validBody, actor(req)));
// PATCH /:id/status
const setStatus = async (req, res) => answer(res, await helper.setStatus(req.validParams.id, req.validBody.enabled, actor(req)));
// POST /:id/delete
const remove = async (req, res) => answer(res, await helper.remove(req.validParams.id, actor(req)));
// POST /:id/image and /:id/pdf
const uploadImage = async (req, res) => answer(res, await helper.upload(req.validParams.id, "image", req.file, actor(req)));
const uploadPdf = async (req, res) => answer(res, await helper.upload(req.validParams.id, "pdf", req.file, actor(req)));

module.exports = { list, one, create, update, setStatus, remove, uploadImage, uploadPdf };
