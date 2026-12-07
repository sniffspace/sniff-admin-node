const express = require("express");
const { validate } = require("../../middlewares/validate.middleware");
const { requireAdmin, requirePermission } = require("../../middlewares/auth.middleware");
const v = require("./dashboard.validator");
const controller = require("./dashboard.controller");

const router = express.Router();
router.use(requireAdmin, requirePermission("dashboard.view"));

router.get("/", validate(v.summary, "query"), controller.summary);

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
