// Reviews - the controller: reads the checked request, calls the helper and
// sends the answer. URLs, permissions and validation are in reviews.routes.js.
const { parseListQuery } = require("../../helpers/pagination.helper");
const response = require("../../helpers/response.helper");
const helper = require("./reviews.helper");
const identityAccess = require("../../services/identity-access.service");
const manage = require("./reviews.manage");
const { SORTS } = require("./reviews.queries");

const answer = (res, r) => (r.status === "1" ? response.success(res, r.message, r.type, r.data) : response.error(res, r.message, r.code, r.type, r.data));
const actor = (req) => ({ id: req.admin.id, role: req.admin.role, user: req.adminUser });

// GET /
const list = async (req, res) => {
  const paging = parseListQuery(req.validQuery, { sortable: Object.keys(SORTS), defaultSort: "created", defaultOrder: "desc" });
  const result = await helper.list(req.validQuery, paging);
  return res.status(200).json({
    success: "1",
    message: "Reviews",
    type: "review_list",
    data: {
      rows: result.rows,
      total: result.total,
      page: result.page,
      per_page: result.perPage,
      total_pages: Math.max(1, Math.ceil(result.total / result.perPage)),
      summary: result.summary,
      notice: result.notice,
    },
  });
};

// GET /:reviewId
const getOne = async (req, res) => answer(res, await helper.getOne(req.validParams.reviewId, identityAccess.isRevealed(req.adminAuthId)));

// PATCH /:reviewId/visibility
const setVisible = async (req, res) =>
  answer(res, await manage.setVisible(req.validParams.reviewId, req.validBody, actor(req)));

// PUT /:reviewId
const editReview = async (req, res) =>
  answer(res, await manage.editReview(req.validParams.reviewId, req.validBody, actor(req)));

// POST /:reviewId/delete
const deleteReview = async (req, res) =>
  answer(res, await manage.deleteReview(req.validParams.reviewId, req.validBody, actor(req)));

module.exports = {
  list,
  getOne,
  setVisible,
  editReview,
  deleteReview,
};
