const express = require("express");
const { validate } = require("../../middlewares/validate.middleware");
const { requireAdmin, requirePermission } = require("../../middlewares/auth.middleware");
const v = require("./customers.validator");
const edit = require("./customers.edit");
const controller = require("./customers.controller");

const router = express.Router();
router.use(requireAdmin);

router.get("/", requirePermission("customers.view"), validate(v.list, "query"), controller.list);

/* CSV of exactly what the list's filters and search match. Checked first (count,
   identity store) so a refusal is a normal JSON answer, then streamed. */
router.get("/export.csv", requirePermission("customers.export"), validate(v.exportQuery, "query"), controller.exportCsv);

router.post("/bulk", requirePermission("customers.edit"), validate(v.bulk), controller.bulk);

router.get("/:id", requirePermission("customers.view"), validate(v.idParam, "params"), controller.getOne);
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
