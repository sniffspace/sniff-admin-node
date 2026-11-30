// Space alerts - the controller: reads the checked request, calls the helper and
// sends the answer. URLs, permissions and validation are in space-alerts.routes.js.
const { parseListQuery } = require('../../helpers/pagination.helper');
const response = require('../../helpers/response.helper');
const identityAccess = require('../../services/identity-access.service');
const helper = require('./space-alerts.helper');

const answer = (res, r, code) => r.status === '1' ? response.success(res, r.message, r.type, r.data, code || r.code) : response.error(res, r.message, r.code, r.type);
const actor = (req) => ({ id: req.admin.id, user: req.adminUser });
const revealed = (req) => identityAccess.isRevealed(req.adminAuthId);

// GET /options/customers
const customerOptions = async (req, res) => response.list(res, 'Customers', 'space_alert_owner_options', await require('../coupons/coupons.helper').options('customers', req.validQuery, LIST_MASKED));
/* Lists, exports and pickers stay masked even after the access code, as in myAdmin (owner, 26 Nov 2026);
   a record's own page shows real details. */
const LIST_MASKED = false;

// GET /
const list = async (req, res) => response.list(res, 'Space alerts', 'space_alert_list', await helper.list(req.validQuery, parseListQuery(req.validQuery, { sortable: Object.keys(helper.sorts), defaultSort: 'id' }), LIST_MASKED));

// GET /:id
const one = async (req, res) => answer(res, await helper.one(req.validParams.id, revealed(req)));

// POST /
const save = async (req, res) => answer(res, await helper.save(null, req.validBody, actor(req)), 201);

// PUT /:id
const update = async (req, res) => answer(res, await helper.save(req.validParams.id, req.validBody, actor(req)));

// POST /:id/delete
const remove = async (req, res) => answer(res, await helper.remove(req.validParams.id, actor(req)));

module.exports = {
  customerOptions,
  list,
  one,
  save,
  update,
  remove,
};
