// Chat - the controller: reads the checked request, calls the helper and
// sends the answer. URLs, permissions and validation are in chat.routes.js.
const { parseListQuery } = require('../../helpers/pagination.helper');
const response = require('../../helpers/response.helper');
const identityAccess = require('../../services/identity-access.service');
const helper = require('./chat.helper');
const v = require('./chat.validator');
/* Owner, 4 Dec 2026: after the access code lists and pickers show real details too, until the window ends (this
   replaces the 26 Nov rule that kept them masked). */

const answer = (res, result) => result.status === '1'
  ? response.success(res, result.message, result.type, result.data, result.code)
  : response.error(res, result.message, result.code, result.type);
const revealed = (req) => identityAccess.isRevealed(req.adminAuthId);

// GET /options/:kind
const options = async (req, res) => {
  const kind = req.params.kind;
  if (kind === 'spaces') return response.list(res, 'Spaces', 'chat_space_options', await helper.spaceOptions(req.validQuery));
  if (kind === 'bookings') return response.list(res, 'Bookings', 'chat_booking_options', await helper.bookingOptions(req.validQuery));
  if (kind !== 'guests' && kind !== 'hosts') return response.error(res, 'Choose guests, hosts, spaces or bookings.', 404, 'not_found');
  return response.list(res, kind === 'guests' ? 'Guests' : 'Hosts', 'chat_participant_options', await helper.participantOptions(kind, req.validQuery, revealed(req)));
};

// GET /
const list = async (req, res) => {
  const paging = parseListQuery(req.validQuery, { sortable: v.sorts, defaultSort: 'last_activity' });
  return response.list(res, 'Conversations', 'chat_list', await helper.list(req.validQuery, paging, revealed(req)));
};

// GET /:id/export
const exportChat = async (req, res) => {
  const prepared = await helper.exportPlan(req.validParams.id, req.validQuery);
  if (prepared.status !== '1') return answer(res, prepared);
  const plan = prepared.data;
  const suffix = `${plan.from ? `-${plan.from}` : ''}${plan.to ? `-to-${plan.to}` : ''}`;
  res.type('text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="sniffspace-chat-${plan.pair.id}${suffix}.csv"`);
  await helper.exportRows(plan, (chunk) => res.write(chunk), { id: req.admin.id, user: req.adminUser });
  return res.end();
};

// GET /:id/messages
const messages = async (req, res) =>
  answer(res, await helper.messages(req.validParams.id, { beforeId: req.validQuery.before_id, includeSpaceTime: req.validQuery.include_space_time !== false, limit: req.validQuery.limit || 50, search: req.validQuery.search || '' }));

// GET /:id
const one = async (req, res) => answer(res, await helper.one(req.validParams.id, revealed(req)));

// PUT /:id/messages/:messageId
const changeMessage = async (req, res) =>
  answer(res, await helper.changeMessage(req.validParams.id, req.validParams.messageId, 'edit', req.validBody, { id: req.admin.id, user: req.adminUser }));

// POST /:id/messages/:messageId/delete
const deleteMessage = async (req, res) =>
  answer(res, await helper.changeMessage(req.validParams.id, req.validParams.messageId, 'delete', req.validBody, { id: req.admin.id, user: req.adminUser }));

module.exports = {
  options,
  list,
  exportChat,
  messages,
  one,
  changeMessage,
  deleteMessage,
  revealed,
};
