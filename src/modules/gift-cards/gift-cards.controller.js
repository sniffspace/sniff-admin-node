// Gift cards - the controller: reads the checked request, calls the helper and
// sends the answer. URLs, permissions and validation are in gift-cards.routes.js.
const { parseListQuery } = require('../../helpers/pagination.helper');
const response = require('../../helpers/response.helper');
const helper = require('./gift-cards.helper');
const identityAccess = require('../../services/identity-access.service');
/* Owner, 4 Dec 2026: after the access code lists and pickers show real details too, until the window ends (this
   replaces the 26 Nov rule that kept them masked). */

const answer = (res, result, code) => result.status === '1'
  ? response.success(res, result.message, result.type, result.data, code || result.code)
  : response.error(res, result.message, result.code, result.type);
const actor = (req) => ({ id: req.admin.id, user: req.adminUser });
const revealed = (req) => identityAccess.isRevealed(req.adminAuthId);

// GET /
const list = async (req, res) => {
  const paging = parseListQuery(req.validQuery, { sortable: helper.SORTABLE, defaultSort: 'id' });
  return response.list(res, 'Gift cards', 'gift_card_list', await helper.list(req.validQuery, paging, revealed(req)));
};

// GET /:id
const one = async (req, res) => answer(res, await helper.one(req.validParams.id, { page: req.validQuery.history_page, perPage: 25 }, revealed(req)));

// POST /
const create = async (req, res) => answer(res, await helper.create(req.validBody, actor(req)), 201);

// PUT /:id
const edit = async (req, res) => answer(res, await helper.edit(req.validParams.id, req.validBody, actor(req)));

// POST /:id/delete
const remove = async (req, res) => answer(res, await helper.remove(req.validParams.id, req.validBody, actor(req)));

module.exports = {
  list,
  one,
  create,
  edit,
  remove,
  revealed,
};
