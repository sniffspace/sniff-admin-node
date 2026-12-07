// Coupons - the controller: reads the checked request, calls the helper and
// sends the answer. URLs, permissions and validation are in coupons.routes.js.
const { parseListQuery } = require('../../helpers/pagination.helper');
const response = require('../../helpers/response.helper');
const helper = require('./coupons.helper');
const identityAccess = require('../../services/identity-access.service');
/* Owner, 4 Dec 2026: after the access code lists and pickers show real details too, until the window ends (this
   replaces the 26 Nov rule that kept them masked). */
/** True while this signed-in session may see real details (its access code window is open). */
const revealed = (req) => identityAccess.isRevealed(req.adminAuthId);

const answer = (res, r, code) => r.status === '1' ? response.success(res, r.message, r.type, r.data, code || r.code) : response.error(res, r.message, r.code, r.type);
const actor = (req) => ({ id: req.admin.id, user: req.adminUser });

// GET /options/customers
const customerOptions = async (req, res) => response.list(res, 'Customers', 'coupon_customer_options', await helper.options('customers', req.validQuery, revealed(req)));

// GET /options/spaces
const spaceOptions = async (req, res) => response.list(res, 'Spaces', 'coupon_space_options', await helper.options('spaces', req.validQuery));

// GET /
const list = async (req, res) => response.list(res, 'Coupons', 'coupon_list', await helper.list(req.validQuery, parseListQuery(req.validQuery, { sortable: Object.keys(helper.sorts), defaultSort: 'id' }), revealed(req)));

// GET /:id
const one = async (req, res) => answer(res, await helper.one(req.validParams.id, identityAccess.isRevealed(req.adminAuthId)));

// POST /
const save = async (req, res) => answer(res, await helper.save(null, req.validBody, actor(req)), 201);

// PUT /:id
const update = async (req, res) => answer(res, await helper.save(req.validParams.id, req.validBody, actor(req)));

// PATCH /:id/status
const setStatus = async (req, res) => answer(res, await helper.setStatus(req.validParams.id, req.validBody.active, actor(req)));

// POST /:id/delete
const remove = async (req, res) => answer(res, await helper.remove(req.validParams.id, actor(req)));

module.exports = {
  customerOptions,
  spaceOptions,
  list,
  one,
  save,
  update,
  setStatus,
  remove,
};
