// Bookings: bookings.view to read the list and a booking; bookings.export for the CSV;
// bookings.cancel to cancel one (for the guest or the host, the app's rules);
// bookings.refund to record a hand-paid refund as sent, or close it.
// Owner decisions: memory admin-booking-cancel-refund-decisions.
const express = require("express");
const { validate } = require("../../middlewares/validate.middleware");
const { requireAdmin, requirePermission } = require("../../middlewares/auth.middleware");
const v = require("./bookings.validator");
const controller = require("./bookings.controller");

const router = express.Router();
router.use(requireAdmin);

/**
 * @swagger
 * /api/bookings:
 *   get:
 *     summary: List bookings with exact server filters and server sort on every column
 *     description: Lists stay masked (the booking row's own masked copies) even after the access code. Each row carries `discount` - its gift card (masked code, who bought it, what the card's history records for this booking and whether that matches) or its coupon, or null.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: sort, description: Empty values go last in both directions and every order ends on the booking ID., schema: { type: string, enum: [id, date, booked, total_cents, discount_cents, space, status] } }
 *       - { in: query, name: order, schema: { type: string, enum: [asc, desc] } }
 *       - { in: query, name: discount, description: gift_check = gift-card bookings whose amount is not what the card's history records for them., schema: { type: string, enum: [any, none, coupon, gift, gift_check] } }
 *     responses:
 *       200: { description: Paginated bookings with counts by status }
 *       400: { description: Invalid filters }
 *       401: { description: Sign-in required }
 *       403: { description: Permission required }
 *       503: { description: The search took too long - narrow it }
 */
router.get("/", requirePermission("bookings.view"), validate(v.list, "query"), controller.list);

/* CSV of exactly what the list's filters and search match; checked first, then streamed. */
router.get("/export.csv", requirePermission("bookings.export"), validate(v.exportQuery, "query"), controller.exportCsv);

/* The guest booking list (myAdmin's guest_booking_list): guests ranked by how many bookings they hold. Declared before /:id. */
router.get("/guests", requirePermission("bookings.view"), validate(v.guests, "query"), controller.guests);

/* CHANGE-2826 - the booking calendar (myAdmin's booking_calendar): counts for a month, then one day's rows. Declared before /:id. */
router.get("/calendar/month", requirePermission("bookings.view"), validate(v.calendarMonth, "query"), controller.month);
router.get("/calendar/day", requirePermission("bookings.view"), validate(v.calendarDay, "query"), controller.day);
router.get("/:id", requirePermission("bookings.view"), validate(v.idParam, "params"), validate(v.detailQuery, "query"), controller.getOne);

router.get("/:id/payment", requirePermission("bookings.view", "finance.view"), validate(v.idParam, "params"), controller.paymentDetails);
router.get("/:id/messages", requirePermission("bookings.view", "chat.view"), validate(v.idParam, "params"), validate(v.messagesQuery, "query"), controller.messages);
router.get("/:id/history", requirePermission("bookings.view"), validate(v.idParam, "params"), validate(v.historyQuery, "query"), controller.history);
/**
 * @swagger
 * /api/bookings/{id}/refund-history:
 *   get:
 *     summary: Refund history of one booking - every money action an admin took on it, newest first
 *     description: Read from the admin rows of dtm_booking_logs (refund recorded, cancelled with settlement, credit taken back, host credited, refund marked as sent, refund closed). Each row has `label`, `at` (Sydney clock), `by` (the admin; masked until the access code), `reason`, `moves` (account guest / host / gift_card, direction credit / debit, amount_cents), and `sent` or `closed_cents` where they apply. At most 50 rows; `truncated` says there were more. Nothing is written.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: integer, minimum: 1 } }
 *     responses:
 *       200: { description: The refund history }
 *       400: { description: Invalid booking id }
 *       401: { description: Sign-in required }
 *       403: { description: Permission required (bookings.view) }
 *       404: { description: No such booking }
 */
router.get("/:id/refund-history", requirePermission("bookings.view"), validate(v.idParam, "params"), controller.refundHistory);

/* Cancel: first what it would do (nothing written), then the cancellation itself with the preview's fingerprint. */
router.get("/:id/cancellation", requirePermission("bookings.cancel"), validate(v.idParam, "params"), validate(v.cancellationQuery, "query"), controller.cancellationPreview);
router.post("/:id/cancel", requirePermission("bookings.cancel"), validate(v.idParam, "params"), validate(v.cancelBody, "body"), controller.cancel);

/* Cancellation and the chosen settlement (the guest wallet, a gift card's share back onto the card, the host
   debit) are committed together; the guest and the host are then emailed, behind the send guard. */
router.get("/:id/cancel-booking", requirePermission("bookings.cancel"), validate(v.idParam, "params"), controller.cancelBookingPreview);
router.post("/:id/cancel-booking", requirePermission("bookings.cancel"), validate(v.idParam, "params"), validate(v.cancelOnlyBody, "body"), controller.cancelBookingOnly);

/* A paid booking can be adjusted before or after cancellation. */
router.get("/:id/credits/:side/:rowId/debit", requirePermission("bookings.refund"), validate(v.creditParams, "params"), controller.creditAdjustment);
router.post("/:id/credits/:side/:rowId/debit", requirePermission("bookings.refund"), validate(v.creditParams, "params"), validate(v.creditDebit, "body"), controller.creditAdjustment);
router.get("/:id/refund-booking", requirePermission("bookings.refund"), validate(v.idParam, "params"), controller.refundPreview);
router.post("/:id/refund-booking", requirePermission("bookings.refund"), validate(v.idParam, "params"), validate(v.refundBookingBody, "body"), controller.recordRefund);

/* Credit the host with NO refund to the guest (docs/ADMIN-MONEY-ACTIONS-CONCEPT.md, shape 1):
   first what it would do, then the one credit row. Uses bookings.refund, the same permission
   as recording a hand-paid refund - both move money on a booking without the app doing it. */
router.get("/:id/host-credit", requirePermission("bookings.refund"), validate(v.idParam, "params"), controller.hostCreditPreview);
router.post("/:id/host-credit", requirePermission("bookings.refund"), validate(v.idParam, "params"), validate(v.hostCreditBody, "body"), controller.creditHost);

/* A refund the team paid by hand: record it as sent (the ledger rows), or close it with nothing sent. */
router.post("/:id/refund/sent", requirePermission("bookings.refund"), validate(v.idParam, "params"), validate(v.refundSent, "body"), controller.markSent);
router.post("/:id/refund/close", requirePermission("bookings.refund"), validate(v.idParam, "params"), validate(v.refundClose, "body"), controller.closeRefund);

module.exports = router;
