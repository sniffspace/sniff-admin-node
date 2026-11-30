// Dogs - the controller: reads the checked request, calls the helper and
// sends the answer. URLs, permissions and validation are in dogs.routes.js.
const response = require('../../helpers/response.helper');
const { parseListQuery } = require('../../helpers/pagination.helper');
const identityAccess = require('../../services/identity-access.service');
const { SORTS } = require('./dogs.queries');
const helper = require('./dogs.helper');
const dogStatus = require('./dogs.status');
const manage = require('./dogs.manage');
const exporter = require('./dogs.export');
const { OPTIONS } = require('./dogs.options');
/* Lists, exports and pickers stay masked even after the access code, as in myAdmin (owner, 26 Nov 2026);
   a record's own page shows real details. */
const LIST_MASKED = false;

// GET /
const list = async (req, res) => {
  const paging = parseListQuery(req.validQuery, { sortable: Object.keys(SORTS), defaultSort: 'id', defaultOrder: 'desc' });
  const data = await helper.list(req.validQuery, paging, LIST_MASKED);
  return response.success(res, 'Dogs', 'dog_list', data);
};

// GET /options
const options = (_req, res) => response.success(res, 'Dog fields', 'dog_options', OPTIONS);

// GET /export.csv
const exportCsv = async (req, res) => {
  const prepared = await exporter.prepare(req.validQuery, LIST_MASKED);
  if (prepared.status !== '1') return response.error(res, prepared.message, prepared.code, prepared.type, prepared.data);
  let closed = false;
  res.on('close', () => { closed = true; });
  res.status(200).set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="sniffspace-dogs-${new Date().toISOString().slice(0, 10)}.csv"`,
    'Cache-Control': 'no-store', 'X-Export-Rows': String(prepared.data.total) });
  try { await exporter.stream(res, prepared, { id: req.admin.id, user: req.adminUser }, () => closed); }
  catch (error) { console.error('[dogs] export failed:', error.message); if (!res.writableEnded) res.end(); }
  return undefined;
};

// POST /
const create = async (req, res) => {
  const r = await manage.create(req.validBody, { id: req.admin.id, user: req.adminUser });
  return r.status === '1' ? res.status(201).json({ success: '1', message: r.message, type: r.type, data: r.data }) : response.error(res, r.message, r.code, r.type, r.data);
};

// GET /:id
const one = async (req, res) => {
  const r = await helper.one(req.validParams.id, identityAccess.isRevealed(req.adminAuthId));
  return r.status === '1' ? response.success(res, r.message, r.type, r.data) : response.error(res, r.message, r.code, r.type, r.data);
};

// PATCH /:id/status
const setStatus = async (req, res) => {
  const r = await dogStatus.status(req.validParams.id, req.validBody.active, { id: req.admin.id, user: req.adminUser });
  return r.status === '1' ? response.success(res, r.message, r.type, r.data) : response.error(res, r.message, r.code, r.type, r.data);
};

// PUT /:id
const edit = async (req, res) => {
  const r = await dogStatus.edit(req.validParams.id, req.validBody, { id: req.admin.id, user: req.adminUser }, req.file);
  return r.status === '1' ? response.success(res, r.message, r.type, r.data) : response.error(res, r.message, r.code, r.type, r.data);
};

// POST /:id/delete
const remove = async (req, res) => {
  const r = await manage.remove(req.validParams.id, { id: req.admin.id, user: req.adminUser });
  return r.status === '1' ? response.success(res, r.message, r.type, r.data) : response.error(res, r.message, r.code, r.type, r.data);
};

module.exports = {
  list,
  options,
  exportCsv,
  create,
  one,
  setStatus,
  edit,
  remove,
};
