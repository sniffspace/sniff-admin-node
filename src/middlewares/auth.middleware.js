// requireAdmin: every /api route except sign-in sits behind it.
// requirePermission("spaces.edit"): every route states what it needs.
const response = require("../helpers/response.helper");
const requestContext = require("../helpers/request-context.helper");
const session = require("../modules/auth/auth.session");
const { PERMISSION_SET } = require("../config/permissions");

const MESSAGES = {
  missing: "Please sign in to continue.",
  invalid: "Your session is not valid any more. Please sign in again.",
  expired: "Your session has ended. Please sign in again.",
  signed_out: "You have been signed out. Please sign in again.",
  inactive: "This admin account has been deactivated.",
  deleted: "This admin account has been deactivated.",
  not_admin: "This account no longer has admin access.",
  no_user: "Your session is not valid any more. Please sign in again.",
};

const bearer = (req) => {
  const header = String(req.headers.authorization || "");
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match ? match[1].trim() : "";
};

const requireAdmin = async (req, res, next) => {
  /* Already checked earlier in this same request (app.js runs it before the large-body parsers): do not read the
     database a second time. Only this function ever sets req.adminResolved. */
  if (req.adminResolved === true) return next();
  const token = bearer(req);
  if (!token) return response.error(res, MESSAGES.missing, 401, "login_token");
  const resolved = await session.resolveSession(token);
  if (!resolved.ok) {
    const status = resolved.reason === "not_admin" || resolved.reason === "inactive" || resolved.reason === "deleted" ? 403 : 401;
    return response.error(res, MESSAGES[resolved.reason] || MESSAGES.invalid, status, status === 401 ? "login_token" : "account_blocked");
  }
  req.admin = resolved.admin;
  req.adminUser = resolved.user;
  req.adminAuthId = resolved.authId;
  req.adminResolved = true;
  /* The identity reads of this request use this session's own access-code token (identity.service). */
  return requestContext.run({ adminId: resolved.admin.id, authId: resolved.authId }, next);
};

const requirePermission = (...permissions) => {
  for (const p of permissions) {
    if (!PERMISSION_SET.has(p)) throw new Error(`Unknown permission "${p}" - add it to src/config/permissions.js`);
  }
  return (req, res, next) => {
    const held = new Set((req.admin && req.admin.permissions) || []);
    if (permissions.every((p) => held.has(p))) return next();
    return response.error(res, "Your role does not allow this action. Ask an administrator if you need it.", 403, "permission");
  };
};

/** Like requirePermission, but ANY one of the permissions is enough (e.g. the list pickers: any list reader). */
const requireAnyPermission = (...permissions) => {
  for (const p of permissions) {
    if (!PERMISSION_SET.has(p)) throw new Error(`Unknown permission "${p}" - add it to src/config/permissions.js`);
  }
  return (req, res, next) => {
    const held = new Set((req.admin && req.admin.permissions) || []);
    if (permissions.some((p) => held.has(p))) return next();
    return response.error(res, "Your role does not allow this action. Ask an administrator if you need it.", 403, "permission");
  };
};

module.exports = { requireAdmin, requirePermission, requireAnyPermission, MESSAGES };
