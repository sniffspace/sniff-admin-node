const { parseListQuery } = require("../../helpers/pagination.helper");
const response = require("../../helpers/response.helper");
const identityAccess = require("../../services/identity-access.service");
const helper = require("./logs.helper");
const exporter = require("./logs.export");
const queries = require("./logs.queries");

const active = { read: 0, export: 0 };
const capacity = { read: 2, export: 1 };
const answer = (res, r) => {
  if (r.code === 429 || r.type === "log_counting") res.setHeader("Retry-After", "2");
  return r.status === "1" ? response.success(res, r.message, r.type, r.data, r.code) : response.error(res, r.message, r.code, r.type);
};
const revealed = req => identityAccess.isRevealed(req.adminAuthId);

/** Keeps simultaneous log operations from consuming the application pool.
 * @param {string} kind - Read or export capacity.
 * @param {Function} handler - Validated route implementation.
 * @returns {Function} Express handler.
 */
function limited(kind, handler) {
  return async (req, res) => {
    if (active[kind] >= capacity[kind]) {
      res.setHeader("Retry-After", "2");
      return response.error(res, "The activity log is busy. Please try again shortly.", 429, "log_busy");
    }
    active[kind]++;
    const closed = () => res.destroyed || req.aborted;
    try { return await handler(req, res, closed); }
    catch (error) {
      if (closed()) return;
      if (res.headersSent) { res.destroy(); return; }
      res.removeHeader("Content-Disposition");
      res.removeHeader("Content-Type");
      const result = helper.readFailure(error);
      return answer(res, result);
    } finally { active[kind]--; }
  };
}

const list = limited("read", async (req, res, closed) => {
  const sort = parseListQuery(req.validQuery, { sortable: Object.keys(queries.SORTS), defaultSort: "created_date", defaultOrder: "desc" });
  if (req.validQuery.page) sort.page = req.validQuery.page;
  const result = await helper.page(req.validQuery, sort, revealed(req), closed);
  if (!closed()) return answer(res, result);
});
const types = limited("read", async (req, res, closed) => {
  const result = await helper.types(req.validQuery, closed);
  if (!closed()) return answer(res, result);
});
const one = limited("read", async (req, res) => answer(res, await helper.one(req.validParams.id, revealed(req), req.validQuery.part)));
const exportCsv = limited("export", async (req, res, closed) => {
  const prepared = helper.prepareExport(req.validQuery);
  if (prepared.status !== "1") return answer(res, prepared);
  const part = prepared.data.state?.part ?? 1;
  res.status(200);
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="sniffspace-activity-log-${prepared.data.day}${part > 1 ? "-part-" + part : ""}.csv"`);
  res.setHeader("Cache-Control", "no-store");
  await exporter.writeExport(res, prepared.data, row => helper.listRow(row, { revealed: false }), closed);
});

module.exports = { list, types, one, exportCsv };
