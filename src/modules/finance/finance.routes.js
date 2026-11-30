// Finance: host payouts (/api/payouts), the hosts' ledger (/api/transactions) and
// the guests' wallets (/api/sniffbank). finance.view reads; finance.payout marks a
// host paid and sees bank details; finance.invoice makes an invoice again;
// finance.adjust adds a credit or records a transfer out of a wallet;
// finance.export downloads CSV. Owner decisions: memory admin-finance-payouts-sniffbank-decisions.
const express = require("express");
const { validate } = require("../../middlewares/validate.middleware");
const { requireAdmin, requirePermission } = require("../../middlewares/auth.middleware");
const v = require("./finance.validator");
const controller = require("./finance.controller");

/* ---------------- /api/payouts ---------------- */

const payoutsRouter = express.Router();
payoutsRouter.use(requireAdmin);

payoutsRouter.get(
  "/",
  requirePermission("finance.view"),
  validate(v.payoutsList, "query"),
  controller.payoutsList,
);
payoutsRouter.get("/export.csv", requirePermission("finance.export"), validate(v.payoutsExport, "query"), controller.payoutsExportCsv);
/* Several hosts at once - before /:hostId so "paid" is never read as a host id. */
payoutsRouter.post("/paid", requirePermission("finance.payout"), validate(v.markPaidMany, "body"), controller.payoutsMarkPaidMany);
payoutsRouter.get("/:hostId", requirePermission("finance.view"), validate(v.hostParam, "params"), validate(v.monthQuery, "query"), controller.payoutsDetail);
payoutsRouter.get("/:hostId/bank", requirePermission("finance.payout"), validate(v.hostParam, "params"), controller.payoutsBank);
payoutsRouter.post("/:hostId/paid", requirePermission("finance.payout"), validate(v.hostParam, "params"), validate(v.markPaid, "body"), controller.payoutsMarkPaid);
/* The saved invoice file, as the host gets it. */
payoutsRouter.get("/:hostId/invoice", requirePermission("finance.view"), validate(v.hostParam, "params"), validate(v.monthQuery, "query"), controller.payoutsInvoiceFile);
payoutsRouter.post("/:hostId/invoice", requirePermission("finance.invoice"), validate(v.hostParam, "params"), validate(v.monthQuery, "body"), controller.payoutsRemakeInvoice);

/* ---------------- /api/transactions ---------------- */

const transactionsRouter = express.Router();
transactionsRouter.use(requireAdmin);
transactionsRouter.get(
  "/",
  requirePermission("finance.view"),
  validate(v.transactionsList, "query"),
  controller.transactionsList,
);
transactionsRouter.get("/export.csv", requirePermission("finance.export"), validate(v.transactionsExport, "query"), controller.transactionsExportCsv);

transactionsRouter.get("/guests", requirePermission("finance.view"), validate(v.guestTransactionsList, "query"), controller.guestTransactions);
transactionsRouter.post("/:id/correction", requirePermission("finance.view", "finance.adjust"), validate(v.transactionId, "params"), validate(v.correction, "body"), controller.correctTransaction);

/* ---------------- /api/sniffbank ---------------- */

const sniffbankRouter = express.Router();
sniffbankRouter.use(requireAdmin);
sniffbankRouter.get(
  "/",
  requirePermission("finance.view"),
  validate(v.guestsList, "query"),
  controller.sniffbankGuests,
);
sniffbankRouter.get(
  "/movements",
  requirePermission("finance.view"),
  validate(v.movementsList, "query"),
  controller.sniffbankMovements,
);
sniffbankRouter.get("/export.csv", requirePermission("finance.export"), validate(v.guestsExport, "query"), controller.sniffbankExportGuests);
sniffbankRouter.get('/banking/bookings/:bookingId', requirePermission('finance.view'), validate(v.bankingBookingParam, 'params'), validate(v.bankingBookingQuery, 'query'), controller.sniffbankBookingTrace);
sniffbankRouter.get("/:userId", requirePermission("finance.view"), validate(v.guestParam, "params"), validate(v.guestQuery, "query"), controller.sniffbankGuest);
sniffbankRouter.post("/:userId/credit", requirePermission("finance.adjust"), validate(v.guestParam, "params"), validate(v.credit, "body"), controller.sniffbankCredit);
/* What Stripe / PayPal charged on a booking's payment, to fill in the transfer's fee. */
sniffbankRouter.get("/:userId/fee", requirePermission("finance.adjust"), validate(v.guestParam, "params"), validate(v.feeQuery, "query"), controller.sniffbankFeePreview);
sniffbankRouter.post("/:userId/transfer", requirePermission("finance.adjust"), validate(v.guestParam, "params"), validate(v.transfer, "body"), controller.sniffbankTransfer);

module.exports = { payoutsRouter, transactionsRouter, sniffbankRouter };
