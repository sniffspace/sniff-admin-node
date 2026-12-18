// Bookings - the controller: reads the checked request, calls the helper and
// sends the answer. URLs, permissions and validation are in bookings.routes.js.
const response = require("../../helpers/response.helper");
const { parseListQuery } = require("../../helpers/pagination.helper");
const helper = require("./bookings.helper");
const identityAccess = require("../../services/identity-access.service");
const cancellation = require("./bookings.cancel");
const refunds = require("./bookings.refunds");
const hostCredit = require("./bookings.hostcredit");
const cancelOnly = require("./bookings.cancelonly");
const refundBooking = require("./bookings.refundbooking");
const bookingHistory = require("./bookings.history");
const bookingRefundHistory = require("./bookings.refundhistory");
const calendar = require("./bookings.calendar");
const guestList = require("./bookings.guests");
const { SORTS } = require("./bookings.queries");
/* Owner, 4 Dec 2026: after the access code the list and the calendar show real details too, until the window ends
   (replacing the 26 Nov rule that kept lists masked). An export stays masked: a downloaded file cannot expire. */
const EXPORT_MASKED = false;

const answer = (res, r) => (r.status === "1" ? response.success(res, r.message, r.type, r.data) : response.error(res, r.message, r.code, r.type, r.data));
const actor = (req) => ({ id: req.admin.id, role: req.admin.role, user: req.adminUser });
/* CHANGE-2820 - real guest / host surname, email and mobile only after the access code. */
const revealed = (req) => identityAccess.isRevealed(req.adminAuthId);
/* A read that hits the time limit (MAX_EXECUTION_TIME) says what to do instead of "Something went wrong". */
const TOO_SLOW = /max_execution_time|maximum statement execution time/i;
const tooSlow = (res) => response.error(res, "This search took too long. Narrow it with a visit date range or a status, then try again.", 503, "too_slow");

// GET /
const list = async (req, res) => {
  const q = req.validQuery;
  const paging = parseListQuery(q, { sortable: Object.keys(SORTS), defaultSort: "id", defaultOrder: "desc" });
  let result;
  try {
    result = await helper.list(q, paging, revealed(req));
  } catch (error) {
    if (TOO_SLOW.test(String(error && error.message))) return tooSlow(res);
    throw error;
  }
  return response.list(res, "Bookings", "booking_list", result);
};

// GET /export.csv
const exportCsv = async (req, res) => {
  let prepared;
  try {
    prepared = await helper.prepareExport(req.validQuery, EXPORT_MASKED);
  } catch (error) {
    if (TOO_SLOW.test(String(error && error.message))) return tooSlow(res);
    throw error;
  }
  if (prepared.status !== "1") return answer(res, prepared);
  let closed = false;
  res.on("close", () => {
    closed = true;
  });
  res.status(200);
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="sniffspace-bookings-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.setHeader("Cache-Control", "no-store");
  try {
    await helper.writeExport(res, prepared, actor(req), () => closed);
  } catch (error) {
    console.error("[bookings] export failed midway:", error.message);
    if (!res.writableEnded) res.end();
  }
  return undefined;
};

// GET /calendar/month
const month = async (req, res) => {
  try {
    return answer(res, await calendar.month(req.validQuery));
  } catch (error) {
    if (TOO_SLOW.test(String(error && error.message))) return tooSlow(res);
    throw error;
  }
};

// GET /guests
const guests = async (req, res) => {
  const paging = parseListQuery(req.validQuery, { sortable: Object.keys(guestList.SORTS), defaultSort: "total_bookings", defaultOrder: "desc" });
  let result;
  try {
    result = await guestList.list(req.validQuery, paging, revealed(req));
  } catch (error) {
    if (TOO_SLOW.test(String(error && error.message))) return response.error(res, "This search took too long. Type more of the name, then try again.", 503, "too_slow");
    throw error;
  }
  return response.success(res, "Guests and their bookings", "booking_guest_list", {
    rows: result.rows,
    total: result.total,
    page: result.page,
    per_page: result.perPage,
    total_pages: Math.max(1, Math.ceil(result.total / result.perPage)),
    identity_revealed: result.identity_revealed,
    identity_pending: result.identity_pending,
    notice: result.notice,
  });
};

// GET /calendar/day
const day = async (req, res) => {
  try {
    return answer(res, await calendar.day(req.validQuery, revealed(req)));
  } catch (error) {
    if (TOO_SLOW.test(String(error && error.message))) return tooSlow(res);
    throw error;
  }
};

// GET /:id
const getOne = async (req, res) => answer(res, await helper.getOne(req.validParams.id, revealed(req), req.validQuery.history === "paged"));

// GET /:id/cancellation
const cancellationPreview = async (req, res) =>
  answer(res, await cancellation.preview(req.validParams.id, req.validQuery.side, revealed(req)));

// POST /:id/cancel
const cancel = async (req, res) =>
  answer(res, await cancellation.cancel(req.validParams.id, req.validBody, actor(req)));

// GET /:id/cancel-booking - preview the cancellation and available ledger adjustments
const cancelBookingPreview = async (req, res) =>
  answer(res, await cancelOnly.preview(req.validParams.id));

// POST /:id/cancel-booking - cancel the affected bookings and apply the confirmed settlement
const cancelBookingOnly = async (req, res) =>
  answer(res, await cancelOnly.cancelBooking(req.validParams.id, req.validBody, actor(req)));

// POST /:id/refund-booking - the two ledgers for an already cancelled booking
const recordRefund = async (req, res) =>
  answer(res, await refundBooking.refundBooking(req.validParams.id, req.validBody, actor(req)));

// GET /:id/host-credit - what crediting the host would do, nothing written
const hostCreditPreview = async (req, res) =>
  answer(res, await hostCredit.preview(req.validParams.id));

// POST /:id/host-credit - the one credit row; the guest is not touched
const creditHost = async (req, res) =>
  answer(res, await hostCredit.credit(req.validParams.id, req.validBody, actor(req)));

// POST /:id/refund/sent
const markSent = async (req, res) =>
  answer(res, await refunds.markSent(req.validParams.id, req.validBody, actor(req)));

// POST /:id/refund/close
const closeRefund = async (req, res) =>
  answer(res, await refunds.closeRefund(req.validParams.id, req.validBody, actor(req)));

/** GET /:id/refund-history - every money action an admin took on the booking, newest first. */
const refundHistory = async (req, res) => answer(res, await bookingRefundHistory.refundHistory(req.validParams.id, revealed(req)));
const history = async (req, res) => answer(res, await bookingHistory.history(req.validParams.id, req.validQuery.cursor, req.validQuery.details === 1 && revealed(req), req.validQuery.scope));

/**
 * Loads messages filed under this booking for its own guest and host.
 *
 * @param {object} req - The validated admin request.
 * @param {object} res - The Express response.
 * @returns {Promise<object>} One page of this booking's messages.
 */
const messages = async (req, res) => {
  const { select, queries } = require("./bookings.queries");
  const { messageFields, shapeMessage } = require("../chat/chat.helper");
  const booking = await queries.clockRecord(req.validParams.id);
  if (!booking) return answer(res, { status: "0", code: 404, message: "That booking does not exist.", type: "not_found" });
  const before = req.validQuery.before_id;
  const rows = await select(`SELECT ${messageFields} FROM dtm_chat_master m JOIN dtm_chat_records r ON r.chat_id = m.id
    WHERE m.booking_id IN (:keys) AND m.dog_owner_id = :guest AND m.space_owner_id = :host ${before ? "AND r.id < :before" : ""}
    ORDER BY r.id DESC LIMIT 11`, { keys: helper.keyCandidates(booking), guest: booking.user_id ?? null, host: booking.space_owner_id ?? null, before });
  const items = rows.slice(0, 10).map(row => shapeMessage(row, { guest_id: Number(booking.user_id), host_id: Number(booking.space_owner_id) }, booking));
  return answer(res, { status: "1", message: "Chat detail", type: "booking_messages", data: { rows: items, next_before_id: rows.length > 10 ? items.at(-1).id : null } });
};

const creditAdjustment = async (req, res) => {
  const { id, side, rowId } = req.validParams;
  return answer(res, await require("./bookings.reversecredit").adjust(id, side, rowId, req.method === "GET" ? null : req.validBody, actor(req)));
};

const paymentDetails = async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  return answer(res, await require("./bookings.payment").details(req.validParams.id, revealed(req)));
};
module.exports = { guests, paymentDetails, creditAdjustment, refundPreview: async (req, res) => answer(res, await refundBooking.preview(req.validParams.id)), messages,
  history,
  refundHistory,
  list,
  exportCsv,
  month,
  day,
  getOne,
  cancellationPreview,
  cancel,
  cancelBookingPreview,
  cancelBookingOnly,
  recordRefund,
  hostCreditPreview,
  creditHost,
  markSent,
  closeRefund,
};
