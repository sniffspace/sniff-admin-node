const express = require("express");
const { validate } = require("../../middlewares/validate.middleware");
const { requireAdmin, requirePermission } = require("../../middlewares/auth.middleware");
const v = require("./dashboard.validator");
const controller = require("./dashboard.controller");

const router = express.Router();
router.use(requireAdmin, requirePermission("dashboard.view"));

/**
 * @swagger
 * /api/dashboard:
 *   get:
 *     summary: Read dashboard counts and comparisons for a visit period and state
 *     description: With overview=1, finance.view adds revenue, national bank and host payout counts. bookings.view adds the five newest bookings in scope. Supports last_7_days, this_month, last_month, last_30_days, this_quarter, this_year and custom dates.
 *     responses:
 *       200: { description: Dashboard with individual tile errors and nullable comparisons }
 *       429: { description: Two other dashboard calculations are in progress }
 *       400: { description: Invalid filters }
 *       401: { description: Sign-in required }
 *       403: { description: Dashboard access required }
 */
router.get("/", validate(v.report, "query"), controller.summary);

/**
 * @swagger
 * /api/dashboard/options:
 *   get:
 *     summary: Read period and state choices for an incomplete dashboard filter
 *     responses:
 *       200: { description: Dashboard period and state options }
 *       401: { description: Sign-in required }
 *       403: { description: Dashboard access required }
 */
router.get('/options', controller.options);

/**
 * @swagger
 * /api/dashboard/income:
 *   get:
 *     summary: Read monthly figures for a calendar year or filtered visit period
 *     description: With overview=1, chart_months and totals include recorded processing fees in cents. With a period of
 *       31 days or less chart_months holds one row per day and bucket is "day"; otherwise one row per month and "month".
 *     responses:
 *       200: { description: Monthly completed bookings and earnings }
 *       429: { description: Two other income calculations are in progress }
 *       400: { description: Invalid filters }
 *       401: { description: Sign-in required }
 *       403: { description: Dashboard access required }
 */
router.get("/income", validate(v.income, "query"), controller.income);

/**
 * @swagger
 * /api/dashboard/map:
 *   get:
 *     summary: Map current space listings at public Australian suburb centres
 *     description: Requires dashboard.view and spaces.view and accepts the dashboard period, from, to, state and refresh filters.
 *     responses:
 *       200: { description: A space layer with its exact total and unlocated count }
 *       400: { description: Invalid dates or state }
 *       401: { description: Sign-in required }
 *       403: { description: Dashboard access required }
 */
router.get('/map', requirePermission('spaces.view'), validate(v.summary, 'query'), controller.map);

/**
 * @swagger
 * /api/dashboard/map/records:
 *   get:
 *     summary: Explore spaces at their saved listing locations
 *     description: State and search filter current listings. Accepts page and per_page and the legacy layer=spaces. Select a pin or unlocated=1 to scope the list. Street addresses require the existing access-code window.
 *     responses:
 *       200: { description: Permitted space pins and an exactly paginated list of spaces }
 *       400: { description: Invalid dates, pagination or map selection }
 *       401: { description: Sign-in required }
 *       403: { description: Dashboard and relevant record access required }
 */
router.get('/map/records', validate(v.mapRecords, 'query'), controller.mapRecords);

module.exports = router;
