const express = require("express");
const { limitedRead } = require("../../middlewares/overview-read.middleware");
const { validate } = require("../../middlewares/validate.middleware");
const { requireAdmin, requirePermission } = require("../../middlewares/auth.middleware");
const v = require("./customers.validator");
const edit = require("./customers.edit");
const create = require("./customers.create");
const controller = require("./customers.controller");

const router = express.Router();
router.use(requireAdmin);

router.get("/", requirePermission("customers.view"), validate(v.list, "query"), limitedRead("users", controller.list));

/* CSV of exactly what the list's filters and search match. Checked first (count,
   identity store) so a refusal is a normal JSON answer, then streamed. */
router.get("/export.csv", requirePermission("customers.export"), validate(v.exportQuery, "query"), limitedRead("export", controller.exportCsv));

router.post("/bulk", requirePermission("customers.edit"), validate(v.bulk), controller.bulk);

const creators = requirePermission("customers.view", "customers.create");
/**
 * @swagger
 * /api/customers/create-options:
 *   get:
 *     summary: Read the customer profile rules and Australian state choices
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Form rules without any customer details }
 * /api/customers:
 *   post:
 *     summary: Create a customer profile with email verification pending at sign-in
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: New customer ID }
 *       400: { description: Invalid customer profile }
 *       401: { description: Session required }
 *       403: { description: Requires both customers.view and customers.create }
 *       409: { description: Existing identity }
 *       422: { description: Value exceeds a sign-in field limit }
 *       503: { description: Sign-in service unavailable }
 */
router.get("/create-options", creators, controller.createOptions);
router.post("/", creators, validate(create.createSchema), controller.createCustomer);

router.get("/:id", requirePermission("customers.view"), validate(v.idParam, "params"), controller.getOne);
/**
 * @swagger
 * /api/customers/{id}/upcoming:
 *   get:
 *     summary: List confirmed future visits in chronological order with space-local times
 *     description: Requires customers.view and bookings.view.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: integer, minimum: 1 } }
 *       - { in: query, name: role, required: true, schema: { type: string, enum: [host, guest] } }
 *       - { in: query, name: space_id, schema: { type: integer, minimum: 1 } }
 *       - { in: query, name: page, schema: { type: integer, minimum: 1 } }
 *       - { in: query, name: per_page, schema: { type: integer, minimum: 1, maximum: 25, default: 5 } }
 *     responses:
 *       200: { description: Upcoming bookings with exact total }
 *       400: { description: Invalid role or pagination }
 *       401: { description: Sign-in required }
 *       403: { description: Customer and booking access required }
 *       404: { description: The requested customer or space is unavailable }
 *       429: { description: The preview is busy }
 *       503: { description: The selection exceeds the preview limit }
 */
router.get("/:id/upcoming", requirePermission("customers.view", "bookings.view"), validate(v.idParam, "params"), validate(v.upcoming, "query"), limitedRead("visits", controller.upcoming));
router.put("/:id", requirePermission("customers.edit"), validate(v.idParam, "params"), validate(edit.schema), controller.updateCustomer);
router.patch("/:id/flags", requirePermission("customers.edit"), validate(v.idParam, "params"), validate(v.flags), controller.setFlags);

router.get("/:id/messages", requirePermission("customers.view"), validate(v.idParam, "params"), validate(v.messages, "query"), controller.messages);

router.get("/:id/sessions", requirePermission("customers.sessions"), validate(v.idParam, "params"), controller.sessions);
router.post("/:id/sessions/sign-out", requirePermission("customers.sessions"), validate(v.idParam, "params"), validate(v.signOut), controller.signOut);
const bank = require("./customers.bank");
const bankEditors = requirePermission("customers.bank", "customers.edit");
router.post("/:id/bank", bankEditors, controller.requireBankAccess, validate(v.idParam, "params"), validate(bank.schema), controller.addBank);
router.put("/:id/bank/:bankId", bankEditors, controller.requireBankAccess, validate(v.bankParams, "params"), validate(bank.schema), controller.updateBank);
router.get("/:id/bank", requirePermission("customers.bank"), validate(v.idParam, "params"), controller.showBank);


router.get("/:id/deletion", requirePermission("customers.delete"), validate(v.idParam, "params"), controller.deletionPreview);
router.post("/:id/delete", requirePermission("customers.delete"), validate(v.idParam, "params"), validate(v.deletion), controller.deleteCustomer);
router.post("/:id/restore", requirePermission("customers.delete"), validate(v.idParam, "params"), controller.restoreCustomer);

module.exports = router;
