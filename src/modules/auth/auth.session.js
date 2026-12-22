// Admin sessions: a signed token in the browser, a row in dtm_user_auth on the
// server. The token alone is never enough - every request re-reads the row
// (signed out?), the user (still active, not deleted?) and the role (still an
// admin role?), so a deactivation in either admin takes effect immediately.
const crypto = require("node:crypto");
const jwt = require("jsonwebtoken");
const models = require("../../models");
const { permissionsForRole } = require("../../config/permissions");
const { siteNow } = require("../../helpers/clock.helper");
const { positiveInt } = require("../../config/env");

const KEY_PREFIX = "node-admin:";
const ADMIN_ACCESS_LEVELS = Object.freeze(["admin", "all"]);

const secret = () => String(process.env.ADMIN_SESSION_SECRET || "");
const ttlMinutes = () => positiveInt(process.env.ADMIN_SESSION_TTL_MINUTES, 480);
const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");
const storedKey = (sessionId) => `${KEY_PREFIX}${sha256(sessionId)}`;

const isAdminRole = (role) => Boolean(role && ADMIN_ACCESS_LEVELS.includes(role.access_level));

const initials = (name) => {
  const words = String(name || "").trim().split(/\s+/).filter(Boolean);
  const first = (words[0] || "")[0] || "";
  const last = words.length > 1 ? (words[words.length - 1] || "")[0] || "" : "";
  return (first + last).toUpperCase() || "A";
};

/** The role row and the permissions it grants (same tables as myAdmin). */
const loadRoleWithPermissions = async (rollId) => {
  const role = await models.Roll.findByPk(rollId, { attributes: ["id", "name", "access_level", "access_type"] });
  if (!role) return { role: null, permissions: [] };
  let granted = [];
  if (role.access_type === "selected" || role.access_type === "exclude") {
    const links = await models.RollAction.findAll({ where: { roll_id: role.id }, attributes: ["action_id"], raw: true });
    const ids = links.map((l) => l.action_id);
    if (ids.length) {
      granted = await models.ModuleAction.findAll({ where: { id: ids }, attributes: ["module_key", "action"], raw: true });
    }
  }
  return { role, permissions: permissionsForRole(role, granted) };
};

/** Who may use the admin: active, not deleted, an admin role. Returns a reason when not. */
const adminEligibility = async (userId) => {
  const user = await models.User.findByPk(userId, {
    attributes: ["id", "firstname", "lastname", "email", "roll_id", "active", "is_deleted", "is_2fa_enable", "emailverification"],
  });
  if (!user) return { ok: false, reason: "no_user" };
  if (String(user.is_deleted) === "1") return { ok: false, reason: "deleted", user };
  if (String(user.active) !== "1") return { ok: false, reason: "inactive", user };
  const { role, permissions } = await loadRoleWithPermissions(user.roll_id);
  if (!isAdminRole(role)) return { ok: false, reason: "not_admin", user };
  return { ok: true, user, role, permissions };
};

/**
 * Who may SIGN IN: everything adminEligibility asks, plus a verified email. myAdmin's
 * check2fa_admin signs an admin in only when dtm_user.emailverification = '1', and checks
 * it at sign-in only - an open session is not ended by it, the same as myAdmin.
 */
const signInEligibility = async (userId) => {
  const eligible = await adminEligibility(userId);
  if (eligible.ok && String(eligible.user.emailverification) !== "1") return { ok: false, reason: "unverified", user: eligible.user };
  return eligible;
};

/**
 * Creates the session row and the token. `realEmail` / `realLastname` come from
 * Laravel at sign-in (dtm_user holds masked values) and live only inside the
 * signed token, so the header shows the person's own name and address.
 */
const issueSession = async ({ user, role, permissions, realEmail, realLastname, timezone }) => {
  const sessionId = crypto.randomBytes(32).toString("base64url");
  const row = await models.UserAuth.create({
    twofa_key: storedKey(sessionId),
    user_id: user.id,
    username: "",
    password: "",
    islogout: 0,
    login_time: siteNow(),
    timezone: timezone ? String(timezone).slice(0, 30) : null,
  });
  const name = [user.firstname, realLastname || user.lastname].map((v) => String(v || "").trim()).filter(Boolean).join(" ");
  const token = jwt.sign({ sid: sessionId, aid: row.id, name, email: realEmail || "" }, secret(), {
    algorithm: "HS256",
    subject: String(user.id),
    expiresIn: `${ttlMinutes()}m`,
    issuer: "sniff-admin-node",
  });
  return { token, user: sessionUser({ user, role, permissions, name, email: realEmail || "" }), authId: row.id };
};

const sessionUser = ({ user, role, permissions, name, email }) => ({
  id: user.id,
  name: name || String(user.firstname || "Admin"),
  email,
  role: { id: role.id, name: role.name },
  permissions,
  avatar: initials(name || user.firstname),
});

/**
 * Reads a bearer token back into a session, or says why it cannot.
 * @returns {Promise<{ok: true, admin: object, authId: number} | {ok: false, reason: string}>}
 */
const resolveSession = async (token) => {
  let claims;
  try {
    claims = jwt.verify(token, secret(), { algorithms: ["HS256"], issuer: "sniff-admin-node" });
  } catch (error) {
    return { ok: false, reason: error && error.name === "TokenExpiredError" ? "expired" : "invalid" };
  }
  const userId = Number(claims.sub);
  const authId = Number(claims.aid);
  if (!Number.isInteger(userId) || !Number.isInteger(authId) || typeof claims.sid !== "string") return { ok: false, reason: "invalid" };

  const row = await models.UserAuth.findByPk(authId, { attributes: ["id", "twofa_key", "user_id", "islogout"] });
  if (!row || Number(row.user_id) !== userId || row.twofa_key !== storedKey(claims.sid)) return { ok: false, reason: "invalid" };
  if (Number(row.islogout) === 1) return { ok: false, reason: "signed_out" };

  const eligible = await adminEligibility(userId);
  if (!eligible.ok) return { ok: false, reason: eligible.reason };

  return {
    ok: true,
    authId,
    // The dtm_user row (masked name/email) - what log rows name, as live's do.
    user: eligible.user,
    admin: sessionUser({ user: eligible.user, role: eligible.role, permissions: eligible.permissions, name: claims.name, email: claims.email }),
  };
};

const endSession = async (authId) => {
  await models.UserAuth.update({ islogout: 1, logout_time: siteNow() }, { where: { id: authId } });
};

/**
 * Ends every OTHER open admin session of one account (a new password: a session someone else holds must
 * not outlive it). Only this admin's own sessions are touched - never the sign-in page's rows.
 *
 * @param {number} userId - The admin whose sessions end.
 * @param {number} keepAuthId - The session that stays open (the one making the change).
 * @returns {Promise<number[]>} The ids of the sessions that were ended.
 */
const endOtherSessions = async (userId, keepAuthId) => {
  const open = await models.UserAuth.findAll({ where: { user_id: userId, islogout: 0 }, attributes: ["id", "twofa_key"], raw: true });
  const ids = open
    .filter((r) => String(r.twofa_key || "").startsWith(KEY_PREFIX) && Number(r.id) !== Number(keepAuthId))
    .map((r) => r.id);
  if (ids.length) await models.UserAuth.update({ islogout: 1, logout_time: siteNow() }, { where: { id: ids } });
  return ids;
};

module.exports = { KEY_PREFIX, storedKey, isAdminRole, adminEligibility, signInEligibility, loadRoleWithPermissions, issueSession, resolveSession, endSession, endOtherSessions, initials };
