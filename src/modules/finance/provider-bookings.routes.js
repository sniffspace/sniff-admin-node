const express = require("express");
const { requireAdmin, requirePermission } = require("../../middlewares/auth.middleware");
const { validate } = require("../../middlewares/validate.middleware");
const { limitedRead } = require("../../middlewares/overview-read.middleware");
const { query } = require("./provider-bookings.validator");
const { list } = require("./provider-bookings.controller");

const router = express.Router();
/**
 * @swagger
 * /api/transactions/provider-bookings:
 *   get:
 *     summary: List eligible paid bookings and matching provider totals in Australian cents
 *     description: Requires finance.view. Amounts are shown only for reconciled settlements.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: search, description: Exact public booking reference or row ID, schema: { type: string } }
 *       - { in: query, name: amounts, description: Include booking and wallet amounts across all matches, schema: { type: string, enum: ["1"] } }
 *       - { in: query, name: period, description: Return the completed ledger for dates alone or a receipt breakdown for payment filters, schema: { type: string, enum: ["1"] } }
 *       - { in: query, name: provider, schema: { type: string, enum: [stripe, paypal] } }
 *       - { in: query, name: booking_state, schema: { type: string, enum: [upcoming, completed, cancelled] } }
 *       - { in: query, name: sync_status, schema: { type: string, enum: [pending, synced, retry, review, skipped] } }
 *       - { in: query, name: guest_min, description: Inclusive minimum in AUD to two decimal places, schema: { type: number, minimum: 0, maximum: 99999999.99 } }
 *       - { in: query, name: guest_max, description: Inclusive maximum in AUD to two decimal places, schema: { type: number, minimum: 0, maximum: 99999999.99 } }
 *       - { in: query, name: paid_min, description: Inclusive minimum in AUD to two decimal places, schema: { type: number, minimum: 0, maximum: 99999999.99 } }
 *       - { in: query, name: paid_max, description: Inclusive maximum in AUD to two decimal places, schema: { type: number, minimum: 0, maximum: 99999999.99 } }
 *       - { in: query, name: fee_min, description: Inclusive minimum in AUD to two decimal places, schema: { type: number, minimum: 0, maximum: 99999999.99 } }
 *       - { in: query, name: fee_max, description: Inclusive maximum in AUD to two decimal places, schema: { type: number, minimum: 0, maximum: 99999999.99 } }
 *       - { in: query, name: net_min, description: Inclusive minimum in AUD to two decimal places, schema: { type: number, minimum: 0, maximum: 99999999.99 } }
 *       - { in: query, name: net_max, description: Inclusive maximum in AUD to two decimal places, schema: { type: number, minimum: 0, maximum: 99999999.99 } }
 *       - { in: query, name: date_from, schema: { type: string, format: date } }
 *       - { in: query, name: date_to, description: Inclusive booking date, schema: { type: string, format: date } }
 *       - { in: query, name: sort, schema: { type: string, enum: [id, booking_id, booking_date, booking_state, provider, booking_cents, guest_cents, paid_cents, fee_cents, net_cents, sync_status, sync_at] } }
 *       - { in: query, name: order, schema: { type: string, enum: [asc, desc] } }
 *       - { in: query, name: page, schema: { type: integer, minimum: 1, maximum: 100000 } }
 *       - { in: query, name: per_page, schema: { type: integer, enum: [10, 25, 50, 100] } }
 *     responses:
 *       200: { description: Paged bookings and exact totals for the entire selection }
 *       400: { description: Invalid filter or pagination }
 *       401: { description: Sign-in required }
 *       403: { description: Finance access required }
 *       429: { description: The report is busy }
 *       503: { description: The report is unavailable or the selection took too long }
 */
router.get("/", requireAdmin, requirePermission("finance.view"), validate(query, "query"), limitedRead("bank", list));

module.exports = router;
