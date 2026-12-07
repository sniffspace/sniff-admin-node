// The one response shape, identical to sniff-node's so the admin app, the
// customer app and every log reader speak the same envelope:
//   { success: "1" | "0", message, type, data }
// `success` is a STRING on purpose (live parity); `type` is a short machine tag
// the client can branch on; `message` is what a person reads.

const SUCCESS_TYPE = "ok";
const GENERIC_ERROR_MESSAGE = "Something went wrong. Please try again.";

const validStatus = (code) => Number.isInteger(code) && code >= 200 && code <= 599;

const { paginationView } = require('./pagination.helper');

/** Attaches navigation to offset lists while preserving message cursors and uncounted histories.
 *
 * @param {object} data - The result returned by the module.
 * @returns {object} The API payload with navigation when applicable.
 */
function withPagination(data) {
  if (!Array.isArray(data?.rows) || !Number.isSafeInteger(data.page) || data.page < 1 ||
      !Number.isSafeInteger(data.per_page) || data.per_page < 1 || 'next_before_id' in data) return data;
  if (data.pagination && data.reads_by === "scan") return data;
  if (data.total === null && typeof data.has_more === 'boolean') {
    return { ...data, previous_page: data.page > 1 ? data.page - 1 : null, next_page: data.has_more ? data.page + 1 : null };
  }
  if (!Number.isSafeInteger(data.total) || data.total < 0) return data;
  const pagination = paginationView({ ...data, rowCount: data.rows.length });
  return { ...data, total_pages: pagination.total_pages, range: { from: pagination.from, to: pagination.to }, pagination };
}

exports.success = (res, message, type = SUCCESS_TYPE, data = null, code = 200) =>
  res.status(validStatus(code) ? code : 200).json({
    success: "1",
    message,
    type: type || SUCCESS_TYPE,
    data: withPagination(data) ?? "",
  });

// A server-driven list: rows plus the paging facts the table needs. Any extra
// keys on the result (notice, identity_revealed...) ride along to the screen.
exports.list = (res, message, type, { rows, total, page, perPage, ...extra }) =>
  exports.success(res, message, type, {
    rows,
    total,
    page,
    per_page: perPage,
    total_pages: perPage > 0 ? Math.max(1, Math.ceil(total / perPage)) : 1,
    ...extra,
  });

exports.error = (res, message, code = 400, type = "", data = null) => {
  const numericCode = Number(code);
  const ok = validStatus(numericCode);
  // A driver or provider string is never an HTTP status; an invalid code means
  // something upstream is broken, so the answer is a plain 500 with no detail.
  return res.status(ok ? numericCode : 500).json({
    success: "0",
    type: ok ? type || "request_error" : "system_error",
    message: ok ? message : GENERIC_ERROR_MESSAGE,
    ...(ok && data !== null ? { data } : {}),
  });
};

exports.GENERIC_ERROR_MESSAGE = GENERIC_ERROR_MESSAGE;
