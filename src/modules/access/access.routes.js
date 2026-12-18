// /api/roles and /api/admins - every route behind the session and its own permission.
const express = require("express");
const { validate } = require("../../middlewares/validate.middleware");
const { requireAdmin, requirePermission } = require("../../middlewares/auth.middleware");
const v = require("./access.validator");
const c = require("./access.controller");

const roles = express.Router();
roles.use(requireAdmin);
roles.get("/", requirePermission("admins.view"), validate(v.listRoles, "query"), c.listRoles);
roles.get("/:id", requirePermission("admins.view"), validate(v.idParam, "params"), c.getRole);
roles.post("/", requirePermission("roles.edit"), validate(v.createRole), c.createRole);
roles.put("/:id", requirePermission("roles.edit"), validate(v.idParam, "params"), validate(v.updateRole), c.updateRole);
roles.delete("/:id", requirePermission("roles.edit"), validate(v.idParam, "params"), c.deleteRole);

const admins = express.Router();
admins.use(requireAdmin);
admins.get("/", requirePermission("admins.view"), validate(v.listAdmins, "query"), c.listAdmins);
const manageAdmins = requirePermission("admins.view", "admins.edit");
admins.get("/candidates", manageAdmins, validate(v.candidates, "query"), c.candidates);
admins.post("/verification", manageAdmins, validate(v.verification), c.verification);
admins.post("/new", manageAdmins, validate(v.createAdmin), c.createAdmin);
admins.post("/", requirePermission("admins.edit"), validate(v.grantAdmin), c.grantAdmin);
admins.patch("/:id", requirePermission("admins.edit"), validate(v.idParam, "params"), validate(v.updateAdmin), c.updateAdmin);
admins.delete("/:id", requirePermission("admins.edit"), validate(v.idParam, "params"), c.revokeAdmin);
admins.post("/:id/sign-out", requirePermission("admins.edit"), validate(v.idParam, "params"), c.signOutEverywhere);

module.exports = { roles, admins };
