// Finance (payouts, transactions, SniffBank) - the controller: reads the checked request, calls the helper and
// sends the answer. URLs, permissions and validation are in finance.routes.js.
const fs = require("fs");
const response = require("../../helpers/response.helper");
const { parseListQuery } = require("../../helpers/pagination.helper");
const identityAccess = require("../../services/identity-access.service");
const payouts = require("./finance.payouts");
const ledger = require("./finance.ledger");
const sniffbank = require("./finance.sniffbank");
const banking = require("./finance.banking");
/* Lists, exports and pickers stay masked even after the access code, as in myAdmin (owner, 26 Nov 2026);
   a record's own page shows real details. */
const LIST_MASKED = false;

const answer = (res, r) => (r.status === "1" ? response.success(res, r.message, r.type, r.data) : response.error(res, r.message, r.code, r.type, r.data));
const actor = (req) => ({ id: req.admin.id, role: req.admin.role, user: req.adminUser });
/* CHANGE-2820 - bank details need the access code as well as the permission. */
const revealed = (req) => identityAccess.isRevealed(req.adminAuthId);
const holds = (req, permission) => ((req.admin && req.admin.permissions) || []).includes(permission);
/* A read that hits the time limit (MAX_EXECUTION_TIME) says what to do instead of "Something went wrong". */
const TOO_SLOW = /max_execution_time|maximum statement execution time/i;
const slowSafe = (handler, hint) => async (req, res) => {
  try {
    return await handler(req, res);
  } catch (error) {
    if (TOO_SLOW.test(String(error && error.message))) return response.error(res, `This search took too long. ${hint}`, 503, "too_slow");
    throw error;
  }
};
const listAnswer = (res, message, type, result, paging, extra = {}) =>
  res.status(200).json({
    success: "1",
    message,
    type,
    data: { rows: result.rows, total: result.total, page: paging.page, per_page: paging.perPage, total_pages: Math.max(1, Math.ceil(result.total / paging.perPage)), notice: result.notice || null, identity_revealed: result.identity_revealed, ...extra },
  });
const sendCsv = (res, r) => {
  if (r.status !== "1") return answer(res, r);
  res.status(200);
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${r.data.file}"`);
  res.setHeader("Cache-Control", "no-store");
  return res.end(r.data.csv);
};

// [payoutsRouter] GET /
const payoutsList = slowSafe(async (req, res) => {
    const q = req.validQuery;
    const paging = parseListQuery(q, { sortable: Object.keys(payouts.SORTS), defaultSort: "amount_cents", defaultOrder: "desc" });
    const result = await payouts.list(q, paging, LIST_MASKED);
    return listAnswer(res, "Host payouts", "payout_list", result, paging, { summary: result.summary, month: result.month });
  }, "Try again in a moment.");

// [payoutsRouter] GET /export.csv
const payoutsExportCsv = async (req, res) => sendCsv(res, await payouts.exportCsv(req.validQuery, actor(req), holds(req, "finance.payout") && revealed(req)));

/* Owner, 26 Nov 2026: "Mark as paid" asks for the access code first - the invoice it makes needs the host's real name,
   which comes from the encryption service only with the code. */
const CODE_FIRST = { status: "0", code: 403, type: "identity_locked", message: "Enter your access code before marking a payout as paid: the invoice needs the host's real name.", data: null };

const CODE_FIRST_INVOICE = { ...CODE_FIRST, message: "Enter your access code before making the invoice: it carries the host's real name." };

// [payoutsRouter] POST /paid
const payoutsMarkPaidMany = async (req, res) => answer(res, revealed(req) ? await payouts.markPaidMany(req.validBody, actor(req)) : CODE_FIRST);

// [payoutsRouter] GET /:hostId
const payoutsDetail = async (req, res) =>
  answer(res, await payouts.detail(req.validParams.hostId, req.validQuery.month, req.validQuery.year, revealed(req)));

// [payoutsRouter] GET /:hostId/bank
const payoutsBank = async (req, res) => answer(res, await payouts.bank(req.validParams.hostId, actor(req), revealed(req)));

// [payoutsRouter] POST /:hostId/paid
const payoutsMarkPaid = async (req, res) =>
  answer(res, revealed(req) ? await payouts.markPaid(req.validParams.hostId, req.validBody, actor(req)) : CODE_FIRST);

// [payoutsRouter] GET /:hostId/invoice
const payoutsInvoiceFile = async (req, res) => {
  const file = await payouts.invoiceFile(req.validParams.hostId, req.validQuery.month, req.validQuery.year);
  if (!file) return response.error(res, "This invoice has not been made yet.", 404, "invoice_not_found");
  res.status(200);
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `inline; filename="${file.name}"`);
  res.setHeader("Cache-Control", "no-store");
  return fs.createReadStream(file.file).on("error", () => res.end()).pipe(res);
};

// [payoutsRouter] POST /:hostId/invoice
const payoutsRemakeInvoice = async (req, res) =>
  answer(res, revealed(req) ? await payouts.remakeInvoice(req.validParams.hostId, req.validBody, actor(req)) : CODE_FIRST_INVOICE);

// [transactionsRouter] GET /
const transactionsList = slowSafe(async (req, res) => {
    const q = req.validQuery;
    const paging = parseListQuery(q, { sortable: Object.keys(ledger.SORTS), defaultSort: "id", defaultOrder: "desc" });
    const result = await ledger.list(q, paging, LIST_MASKED);
    return listAnswer(res, "Host transactions", "transaction_list", result, paging, { summary: result.summary });
  }, "Narrow it with a host or a date range, then try again.");

// [transactionsRouter] GET /export.csv
const transactionsExportCsv = async (req, res) => {
  const prepared = await ledger.prepareExport(req.validQuery, LIST_MASKED);
  if (prepared.status !== "1") return answer(res, prepared);
  let closed = false;
  res.on("close", () => {
    closed = true;
  });
  res.status(200);
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="sniffspace-host-transactions-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.setHeader("Cache-Control", "no-store");
  try {
    await ledger.writeExport(res, prepared, actor(req), () => closed);
  } catch (error) {
    console.error("[finance] transactions export failed midway:", error.message);
    if (!res.writableEnded) res.end();
  }
  return undefined;
};

// [sniffbankRouter] GET /
const sniffbankGuests = slowSafe(async (req, res) => {
    const q = req.validQuery;
    const paging = parseListQuery(q, { sortable: Object.keys(sniffbank.GUEST_SORTS), defaultSort: "balance_cents", defaultOrder: "desc" });
    const result = await sniffbank.guests(q, paging, revealed(req));
    return listAnswer(res, "SniffBank", "sniffbank_list", result, paging, { summary: result.summary });
  }, "Try again in a moment.");

// [sniffbankRouter] GET /movements
const sniffbankMovements = slowSafe(async (req, res) => {
    const q = req.validQuery;
    const paging = parseListQuery(q, { sortable: Object.keys(sniffbank.MOVEMENT_SORTS), defaultSort: "id", defaultOrder: "desc" });
    const result = await sniffbank.movements(q, paging, revealed(req));
    return listAnswer(res, "SniffBank movements", "sniffbank_movements", result, paging);
  }, "Narrow it with a customer or a date range, then try again.");

// [sniffbankRouter] GET /export.csv
const sniffbankExportGuests = async (req, res) => sendCsv(res, await sniffbank.exportGuests(req.validQuery, actor(req), revealed(req)));

// [sniffbankRouter] GET /banking/bookings/:bookingId
const sniffbankBookingTrace = async (req, res) =>
  answer(res, await banking.bookingTrace(req.validParams.bookingId, req.validQuery.check_provider));

// [sniffbankRouter] GET /:userId
const sniffbankGuest = async (req, res) => {
  const paging = parseListQuery(req.validQuery, { sortable: ["id"], defaultSort: "id", defaultOrder: "desc" });
  return answer(res, await sniffbank.guest(req.validParams.userId, paging, revealed(req)));
};

// [sniffbankRouter] POST /:userId/credit
const sniffbankCredit = async (req, res) =>
  answer(res, await sniffbank.credit(req.validParams.userId, req.validBody, actor(req)));

// [sniffbankRouter] GET /:userId/fee
const sniffbankFeePreview = async (req, res) =>
  answer(res, await sniffbank.feePreview(req.validParams.userId, req.validQuery.booking_id, req.validQuery.amount_cents));

// [sniffbankRouter] POST /:userId/transfer
const sniffbankTransfer = async (req, res) =>
  answer(res, await sniffbank.transfer(req.validParams.userId, req.validBody, actor(req)));

module.exports = {
  payoutsList,
  payoutsExportCsv,
  payoutsMarkPaidMany,
  payoutsDetail,
  payoutsBank,
  payoutsMarkPaid,
  payoutsInvoiceFile,
  payoutsRemakeInvoice,
  guestTransactions: slowSafe(async (req, res) => {
    const q = req.validQuery;
    const paging = parseListQuery(q, { sortable: Object.keys(sniffbank.MOVEMENT_SORTS), defaultSort: "id", defaultOrder: "desc" });
    return listAnswer(res, "Guest transactions", "guest_transactions", await sniffbank.movements(q, paging, LIST_MASKED), paging);
  }, "Narrow the search with a guest or date range."),
  correctTransaction: async (req, res) => answer(res, await require("./finance.correction").correct(req.validParams.id, req.validBody, actor(req))),
  transactionsList,
  transactionsExportCsv,
  sniffbankGuests,
  sniffbankMovements,
  sniffbankExportGuests,
  sniffbankBookingTrace,
  sniffbankGuest,
  sniffbankCredit,
  sniffbankFeePreview,
  sniffbankTransfer,
};
