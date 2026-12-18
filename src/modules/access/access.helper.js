// Admin users and roles - myAdmin's user_list / user_edit / change_status and
// access_list / access_edit / set_modules, on the same tables and fields:
//   dtm_rolls      (id, name, access_level, access_type, created_date, updated_date)
//   dtm_roll_action(roll_id, action_id)  -> dtm_module_action rows
//   dtm_user       (roll_id, active, is_2fa_enable)
// No table or column is added (owner rule). Differences from myAdmin, on purpose:
//   - an admin is never hard-deleted: "remove admin" moves the account back to
//     the customer role (myAdmin's delete_user removed the dtm_user row);
//   - a role save rewrites ONLY the action rows this admin manages, so links the
//     new admin knows nothing about (banners, pages…) survive untouched;
//   - guards myAdmin lacks: no self-lockout, never zero full-access admins,
//     no deleting a role that people still hold.
const models = require("../../models");
const { catalogueSearch } = require("../../helpers/search.helper");
const { ACTIONS, PERMISSIONS, PERMISSION_SET, MANAGED_PAIRS, pairKey, isMapped, permissionsForRole } = require("../../config/permissions");
const { siteNow } = require("../../helpers/clock.helper");
const log = require("../../helpers/log.helper");
const { identity } = require("../../services/identity.service");
const provisioning = require("../../services/account-provisioning.service");
const picker = require("../coupons/coupons.helper");
const { showsReal, isPending, listIdentity, listIdentityNotice } = require("../../helpers/list-identity.helper");

const ok = (message, type, data, code = 200) => ({ status: "1", code, type, message, data });
const fail = (code, type, message, data = null) => ({ status: "0", code, type, message, data });

const ADMIN_LEVELS = ["admin", "all"];
const isAdminRole = (role) => Boolean(role && ADMIN_LEVELS.includes(role.access_level));

/* ---------------- shared reads ---------------- */

const allRoles = () => models.Roll.findAll({ attributes: ["id", "name", "access_level", "access_type", "created_date", "updated_date"] });

// Permissions backed by the same non-empty set of actions always change together.
const actionGroups = new Map();
for (const key of PERMISSIONS) {
  if (!ACTIONS[key].length) continue;
  const signature = JSON.stringify(ACTIONS[key].map(([m, a]) => pairKey(m, a)).sort());
  if (!actionGroups.has(signature)) actionGroups.set(signature, []);
  actionGroups.get(signature).push(key);
}
const linkedPermissions = new Map();
for (const group of actionGroups.values()) {
  if (group.length > 1) {
    for (const key of group) linkedPermissions.set(key, group.filter(other => other !== key));
  }
}

/**
 * Fetches the effective permissions for each role with one grant read and one action read.
 * @param {object[]} roles - Admin roles on this screen.
 * @param {object} [transaction] - Account transaction, if the role is being locked for assignment.
 * @returns {Promise<object>} Permissions by role and the actions this installation supports.
 */
const roleAccess = async (roles, transaction) => {
  const ids = roles.filter(role => role.access_type !== "all").map(role => role.id);
  const [links, actions] = await Promise.all([
    ids.length ? models.RollAction.findAll({ where: { roll_id: ids }, attributes: ["roll_id", "action_id"], raw: true, transaction }) : [],
    models.ModuleAction.findAll({ attributes: ["id", "module_key", "action"], raw: true, transaction }),
  ]);
  const byId = new Map(actions.map(action => [String(action.id), action]));
  const grants = new Map(roles.map(role => [String(role.id), []]));
  for (const link of links) {
    const action = byId.get(String(link.action_id));
    if (action) grants.get(String(link.roll_id))?.push(action);
  }
  const available = new Set(actions.map(a => pairKey(a.module_key, a.action)));
  return {
    permissions: new Map(roles.map(role => [String(role.id), permissionsForRole(role, grants.get(String(role.id)))])),
    catalogue: PERMISSIONS.map(key => {
      const assignable = ACTIONS[key].some(([m, a]) => available.has(pairKey(m, a)));
      const linked = assignable && linkedPermissions.get(key);
      return {
        key,
        assignable,
        full_access_only: ACTIONS[key].length === 0,
        ...(linked ? { linked_permissions: linked } : {}),
      };
    }),
  };
};

/**
 * Builds the same summary for the list, editor and saved role.
 * @param {object[]} roles - Roles visible in the admin.
 * @returns {Promise<object>} Roles with exact non-deleted member counts and the current catalogue.
 */
const describeRoles = async (roles) => {
  const [{ permissions, catalogue }, totals] = await Promise.all([
    roleAccess(roles),
    roles.length ? models.User.count({ where: { roll_id: roles.map(r => r.id), is_deleted: "0" }, group: ["roll_id"] }) : [],
  ]);
  const counts = new Map(totals.map(row => [String(row.roll_id), Number(row.count)]));
  const rows = roles.map(role => ({
    id: role.id,
    name: role.name,
    access_level: role.access_level,
    access_type: role.access_type,
    full_access: role.access_type === "all",
    permissions: permissions.get(String(role.id)),
    users: counts.get(String(role.id)) || 0,
    updated_date: role.updated_date || null,
  }));
  return { rows, catalogue };
};

/**
 * Searches administrator roles before reading their member counts and permissions.
 *
 * @param {{search?:string}} query - Validated role search.
 * @returns {Promise<object>} Matching roles and catalogue totals.
 */
const listRoles = async ({ search } = {}) => {
  const roles = (await allRoles()).filter(isAdminRole).sort((a, b) => a.id - b.id);
  const matches = catalogueSearch(search);
  const selected = roles.filter(role => matches(role.id, role.name));
  const data = await describeRoles(selected);
  return ok("Roles", "role_list", { ...data, available: roles.length, total: selected.length });
};

const getRole = async (id) => {
  const role = await models.Roll.findByPk(id);
  if (!isAdminRole(role)) return fail(404, "not_found", "That role does not exist.");
  const { rows, catalogue } = await describeRoles([role]);
  return ok("Role", "role", { role: rows[0], catalogue });
};

/**
 * Checks the current session's authority over the target and any new rights.
 * @param {object} admin - Actor resolved by the session middleware.
 * @param {object[]} roles - Current or proposed admin roles.
 * @param {string[]} requested - Additional permissions being granted.
 * @param {object} [transaction] - Current role assignment transaction.
 * @returns {Promise<boolean>} Whether the actor holds all the affected permissions.
 */
const mayManage = async (admin, roles, requested = [], transaction) => {
  const held = new Set(admin.permissions || []);
  if (PERMISSIONS.every(key => held.has(key))) return true;
  if (requested.some(key => !held.has(key)) || roles.some(role => role.access_type === "all")) return false;
  if (!roles.length) return true;
  const { permissions } = await roleAccess(roles, transaction);
  return roles.every(role => permissions.get(String(role.id)).every(key => held.has(key)));
};

const outsideRole = () => fail(403, "permission", "You can only manage roles and permissions that your own role includes.");

const nameTaken = async (name, exceptId = null) => {
  const wanted = name.trim().toLowerCase();
  return (await allRoles()).some((r) => String(r.name).trim().toLowerCase() === wanted && String(r.id) !== String(exceptId));
};

const createRole = async ({ name, permissions = [] }, admin) => {
  if (await nameTaken(name)) return fail(409, "duplicate", `A role named “${name}” already exists.`);
  const unassignable = permissions.filter((p) => !isMapped(p));
  if (unassignable.length) return fail(400, "validation", unassignableMessage(unassignable), { field: "permissions", permissions: unassignable });

  if (!(await mayManage(admin, [], permissions))) return outsideRole();
  const now = siteNow();
  const { role, error } = await models.tx.run(async (transaction) => {
    const grants = await prepareGrants(permissions, transaction);
    if (grants.error) return grants;
    // Same row myAdmin's access_edit creates: an admin-level role with a selected list.
    const id = await models.sequence.nextRoleId(transaction);
    const created = await models.Roll.create(
      { id, name: name.trim(), access_level: "admin", access_type: "selected", created_date: now, updated_date: now },
      { transaction },
    );
    await writeGrants(created.id, grants, transaction);
    return { role: created };
  });
  if (error) return error;
  await log.writeActivity({ user: admin.user, logType: "Admin role created", description: `Role “${role.name}” created`, newData: { name: role.name, permissions } });
  const result = await getRole(role.id);
  return ok(`Role “${role.name}” has been created.`, "role_created", result.data, 201);
};

const unassignableMessage = (keys) =>
  `${keys.join(", ")} ${keys.length === 1 ? "is" : "are"} only available to full-access roles.`;

/**
 * Checks the installed actions before changing the role or replacing its existing grants.
 * @param {string[]} permissions - Requested permissions for a selected role.
 * @param {object} transaction - Current role save transaction.
 * @returns {Promise<object>} Action IDs to replace, or a validation failure for unavailable permissions.
 */
const prepareGrants = async (permissions, transaction) => {
  const managed = await models.ModuleAction.findAll({ attributes: ["id", "module_key", "action"], raw: true, transaction });
  const available = new Set(permissionsForRole({ access_type: "selected" }, managed));
  const unavailable = permissions.filter(key => !available.has(key));
  if (unavailable.length) {
    return { error: fail(400, "validation", "Some selected permissions are unavailable. Refresh the role and try again.",
      { field: "permissions", permissions: unavailable }) };
  }
  const managedSet = new Set(MANAGED_PAIRS);
  const managedIds = managed.filter((a) => managedSet.has(pairKey(a.module_key, a.action))).map((a) => a.id);
  const wantedPairs = new Set(permissions.flatMap((p) => ACTIONS[p].map(([m, a]) => pairKey(m, a))));
  const wantedIds = [...new Set(managed.filter((a) => wantedPairs.has(pairKey(a.module_key, a.action))).map((a) => a.id))];
  return { managedIds, wantedIds };
};

/**
 * Replaces the role's managed actions while preserving its other links.
 * @param {number} rollId - Role being saved.
 * @param {object} grants - Validated action IDs from the current installation.
 * @param {object} transaction - Current role save transaction.
 * @returns {Promise<void>} Resolves after all action rows have been saved.
 */
const writeGrants = async (rollId, { managedIds, wantedIds }, transaction) => {
  if (managedIds.length) await models.RollAction.destroy({ where: { roll_id: rollId, action_id: managedIds }, transaction });
  if (wantedIds.length) await models.RollAction.bulkCreate(wantedIds.map((action_id) => ({ roll_id: rollId, action_id })), { transaction });
};

const updateRole = async (id, { name, permissions, full_access: fullAccess }, admin) => {
  const role = await models.Roll.findByPk(id);
  if (!role || !isAdminRole(role)) return fail(404, "not_found", "That role does not exist.");
  if (role.access_type === "exclude") {
    return fail(409, "unsupported", "This role has custom access rules. You can view its permissions here.");
  }
  if (name !== undefined && (await nameTaken(name, role.id))) return fail(409, "duplicate", `A role named “${name}” already exists.`);

  const before = { name: role.name, full_access: role.access_type === "all", permissions: (await roleAccess([role])).permissions.get(String(role.id)) };
  const nextFull = fullAccess === undefined ? role.access_type === "all" : Boolean(fullAccess);
  const nextPermissions = nextFull ? [...PERMISSIONS] : permissions !== undefined ? permissions : before.permissions;

  if (!nextFull) {
    const unassignable = nextPermissions.filter((p) => !isMapped(p));
    if (unassignable.length) return fail(400, "validation", unassignableMessage(unassignable), { field: "permissions", permissions: unassignable });
  }

  if (!(await mayManage(admin, [role], nextPermissions))) return outsideRole();

  // Editing requires both the list and the editor.
  if (String(role.id) === String(admin.role.id) && (!nextPermissions.includes("roles.edit") || !nextPermissions.includes("admins.view"))) {
    return fail(409, "self_lockout", "Your own role needs access to admin users and roles, and permission to edit roles.");
  }
  // Never leave the site without a full-access admin.
  if (role.access_type === "all" && !nextFull && (await activeFullAccessAdmins(role.id)) === 0) {
    return fail(409, "last_full_access", "At least one active full-access administrator must remain. Give another role full access first.");
  }

  const error = await models.tx.run(async (transaction) => {
    const grants = nextFull ? null : await prepareGrants(nextPermissions, transaction);
    if (grants?.error) return grants.error;
    const fields = { updated_date: siteNow() };
    if (name !== undefined) fields.name = name.trim();
    fields.access_type = nextFull ? "all" : "selected";
    await models.Roll.update(fields, { where: { id: role.id }, transaction });
    if (grants) await writeGrants(role.id, grants, transaction);
  });
  if (error) return error;

  const { role: after, catalogue } = (await getRole(role.id)).data;
  await log.writeActivity({
    user: admin.user,
    logType: "Admin role updated",
    description: `Role “${after.name}” updated`,
    oldData: { name: before.name, full_access: before.full_access, permissions: before.permissions },
    newData: { name: after.name, full_access: after.full_access, permissions: after.permissions },
  });
  return ok(`Role “${after.name}” has been saved.`, "role_saved", { role: after, catalogue });
};

/** Active, not deleted admins whose role is full access, not counting `exceptRoleId`. */
const activeFullAccessAdmins = async (exceptRoleId = null, exceptUserId = null) => {
  const roles = (await allRoles()).filter((r) => r.access_type === "all" && isAdminRole(r) && String(r.id) !== String(exceptRoleId));
  if (!roles.length) return 0;
  const users = await models.User.findAll({ where: { roll_id: roles.map(r => r.id), active: "1", is_deleted: "0" }, attributes: ["id"], raw: true });
  return users.filter(user => String(user.id) !== String(exceptUserId)).length;
};

const deleteRole = async (id, admin) => {
  const role = await models.Roll.findByPk(id);
  if (!role || !isAdminRole(role)) return fail(404, "not_found", "That role does not exist.");
  if (role.access_type === "all") return fail(409, "protected", "A full-access role cannot be deleted.");
  if (!(await mayManage(admin, [role]))) return outsideRole();
  const holders = await models.User.count({ where: { roll_id: role.id, is_deleted: "0" } });
  if (holders > 0) {
    return fail(409, "in_use", `“${role.name}” is held by ${holders} ${holders === 1 ? "person" : "people"}. Move them to another role first.`, { users: holders });
  }
  await models.tx.run(async (transaction) => {
    await models.RollAction.destroy({ where: { roll_id: role.id }, transaction });
    await models.Roll.destroy({ where: { id: role.id }, transaction });
  });
  await log.writeActivity({ user: admin.user, logType: "Admin role deleted", description: `Role “${role.name}” deleted`, oldData: { id: role.id, name: role.name } });
  return ok(`Role “${role.name}” has been deleted.`, "role_deleted", { id: role.id });
};

/* ---------------- admin users ---------------- */

/*
 * CHANGE-2820 - an admin account is a customer account with a role, so its real
 * email and surname sit in the sign-in store too. Until the admin enters the
 * access code the list shows the masked copies dtm_user holds (the same ones the
 * old admin's user list printed); with a code, the real values come from the
 * store. `lookup` is the identity.lookup result (null / not-ok while masked).
 */
const adminRow = (user, rolesById, lookup = null, revealed = false) => {
  const real = revealed && lookup && lookup.ok ? lookup.byId.get(Number(user.id)) : null;
  const identityState = !revealed ? "masked" : !lookup || !lookup.ok ? "unavailable" : !real ? "missing" : real.unreadable ? "unreadable" : "ok";
  return {
    id: user.id,
    firstname: user.firstname || "",
    lastname: revealed ? (real ? real.lastname : null) : user.lastname || "",
    email: revealed ? (real ? real.email : null) : user.email || "",
    identity: identityState,
    role: rolesById.get(String(user.roll_id)) ? { id: user.roll_id, name: rolesById.get(String(user.roll_id)).name } : null,
    active: String(user.active) === "1" ? "1" : "0",
    is_2fa_enable: String(user.is_2fa_enable) === "1" ? "1" : "0",
    last_login_time: user.last_login_time || null,
  };
};

const ADMIN_SORTS = ["id", "firstname", "last_login_time"];

/**
 * Admin users are a handful of rows (3 on live), so the list is filtered and
 * paged in memory after one indexed read by role - every filter still runs on
 * the server and answers the standard list shape.
 */
const listAdmins = async ({ page, perPage, sort, order, search, role_id: roleId, active, two_fa: twoFa, revealed = false }) => {
  const roles = (await allRoles()).filter(isAdminRole);
  const rolesById = new Map(roles.map((r) => [String(r.id), r]));
  const users = await models.User.findAll({
    where: { roll_id: roles.map((r) => r.id), is_deleted: "0" },
    attributes: ["id", "firstname", "lastname", "email", "roll_id", "active", "is_2fa_enable", "last_login_time"],
    raw: true,
  });

  /* Real email / surname only after the access code, from the sign-in store - on the list too, until the window ends
     (owner, 4 Dec 2026), read as a list's are: one still being read keeps the masked copies for that moment. */
  const lookup = revealed ? await identity.forList(users.map((u) => u.id)) : null;
  const matches = catalogueSearch(search);
  const row = (u) => (showsReal(revealed, lookup, u.id) ? adminRow(u, rolesById, lookup, true) : { ...adminRow(u, rolesById, null, false), identity: isPending(revealed, lookup, u.id) ? "pending" : "masked" });
  let rows = users.map(row);
  if (search) rows = rows.filter(r => matches(r.id, r.firstname, r.role?.name));
  if (roleId !== undefined) rows = rows.filter((r) => r.role && String(r.role.id) === String(roleId));
  if (active !== undefined) rows = rows.filter((r) => r.active === active);
  if (twoFa !== undefined) rows = rows.filter((r) => r.is_2fa_enable === twoFa);

  const dir = order === "asc" ? 1 : -1;
  const key = ADMIN_SORTS.includes(sort) ? sort : "id";
  rows.sort((a, b) => {
    const av = a[key] === null ? "" : a[key];
    const bv = b[key] === null ? "" : b[key];
    const cmp = typeof av === "number" && typeof bv === "number" ? av - bv : String(av).localeCompare(String(bv));
    return cmp !== 0 ? cmp * dir : (a.id - b.id) * dir;
  });

  const total = rows.length;
  const start = (page - 1) * perPage;
  return {
    rows: rows.slice(start, start + perPage),
    total,
    page,
    perPage,
    ...listIdentity(revealed, lookup),
    notice: users.length ? listIdentityNotice(revealed, lookup) : null,
  };
};

const loadAdminTarget = async (id) => {
  const user = await models.User.findByPk(id, { attributes: ["id", "firstname", "lastname", "email", "roll_id", "active", "is_deleted", "is_2fa_enable", "emailverification"] });
  if (!user || String(user.is_deleted) === "1") return null;
  return user;
};

/** PATCH an admin: role, active, email code. Self-protection and the last-full-access rule apply. */
const updateAdmin = async (id, changes, admin, revealed = false) => {
  const target = await loadAdminTarget(id);
  const roles = await allRoles();
  const rolesById = new Map(roles.map((r) => [String(r.id), r]));
  const currentRole = target && rolesById.get(String(target.roll_id));
  if (!target || !isAdminRole(currentRole)) return fail(404, "not_found", "That admin user does not exist.");

  const isSelf = String(target.id) === String(admin.id);
  if (isSelf && changes.roll_id !== undefined && String(changes.roll_id) !== String(target.roll_id)) {
    return fail(409, "self_change", "You cannot change your own role. Ask another administrator.");
  }
  if (isSelf && changes.active === "0") return fail(409, "self_change", "You cannot deactivate your own account.");

  let nextRole = currentRole;
  if (changes.roll_id !== undefined) {
    nextRole = rolesById.get(String(changes.roll_id));
    if (!nextRole || !isAdminRole(nextRole)) return fail(400, "validation", "Choose one of the admin roles.", { field: "roll_id" });
  }

  const losesFullAccess =
    currentRole.access_type === "all" &&
    String(target.active) === "1" &&
    (nextRole.access_type !== "all" || changes.active === "0");
  if (losesFullAccess && (await activeFullAccessAdmins(null, target.id)) === 0) {
    return fail(409, "last_full_access", "This is the last active full-access administrator. Give someone else full access first.");
  }

  if (!(await mayManage(admin, currentRole === nextRole ? [currentRole] : [currentRole, nextRole]))) return outsideRole();
  const fields = {};
  if (changes.roll_id !== undefined) fields.roll_id = Number(changes.roll_id);
  if (changes.active !== undefined) fields.active = changes.active;
  if (changes.is_2fa_enable !== undefined) fields.is_2fa_enable = changes.is_2fa_enable;
  if (!Object.keys(fields).length) return fail(400, "validation", "Nothing to change.");

  const before = { roll_id: target.roll_id, active: String(target.active), is_2fa_enable: String(target.is_2fa_enable) };
  await models.User.update(fields, { where: { id: target.id } });
  // A deactivated admin's open sessions end now, not at their next click.
  if (fields.active === "0") await endAdminSessions(target.id);

  const after = { ...before, ...fields };
  await log.writeActivity({
    user: admin.user,
    logType: "Admin user updated",
    description: `Admin user ${target.id} (${target.email || "no email"}) updated`,
    oldData: before,
    newData: after,
    changes: Object.keys(fields),
  });
  const fresh = await loadAdminTarget(target.id);
  return ok("The admin user has been saved.", "admin_saved", adminRow(fresh, rolesById, revealed ? await identity.lookup([fresh.id], { exact: true }) : null, revealed));
};

/**
 * Finds eligible accounts using the same masked identity search as the customer picker.
 * @param {object} query - Validated text and page.
 * @param {boolean} revealed - Current session's access window.
 * @returns {Promise<object>} Candidates with stable account ids.
 */
async function candidates(query, revealed) {
  const page = await picker.options("customers", query, revealed);
  const eligible = page.rows.length ? await models.User.findAll({
    where: { id: page.rows.map(row => row.id), active: "1", emailverification: "1" }, attributes: ["id"], raw: true,
  }) : [];
  const ids = new Set(eligible.map(row => Number(row.id)));
  return ok("Eligible accounts", "admin_candidates", {
    rows: page.rows.filter(row => ids.has(row.id)), notice: page.notice, identity_revealed: page.identity_revealed,
    has_more: page.page * page.perPage < page.total,
  });
}

/**
 * Checks the selected role before provisioning and again under a row lock before writing.
 * @param {number} id - Requested role.
 * @param {object} admin - Session assigning access.
 * @param {object} [transaction] - Account creation transaction.
 * @returns {Promise<object|null>} Refusal or null when assignable.
 */
async function authoriseRole(id, admin, transaction) {
  const role = await models.Roll.findByPk(id, transaction ? { transaction, lock: transaction.LOCK.UPDATE } : {});
  if (!isAdminRole(role)) return fail(400, "validation", "Choose one of the admin roles.", { field: "roll_id" });
  return await mayManage(admin, [role], [], transaction) ? null : outsideRole();
}

const verification = (email, admin) => provisioning.requestVerification(email, admin, "admin");

/**
 * Creates a separate admin identity without ever promoting an email match.
 * @param {object} input - Validated new account.
 * @param {object} admin - Current administrator.
 * @returns {Promise<object>} Creation response or role error.
 */
async function createAdmin(input, admin) {
  const denied = await authoriseRole(input.roll_id, admin);
  return denied || provisioning.provisionAccount(input, admin, { kind: "admin", authoriseRole });
}

/** Give an admin role to an existing account (by user id - the stored email is masked). */
const grantAdmin = async ({ user_id: userId, roll_id: rollId }, admin, revealed = false) => {
  const target = await loadAdminTarget(userId);
  if (!target) return fail(404, "not_found", `There is no active account with id ${userId}.`, { field: "user_id" });
  if (String(target.active) !== "1") return fail(409, "inactive", "That account is deactivated. Reactivate it before giving it an admin role.");
  const roles = await allRoles();
  const rolesById = new Map(roles.map((r) => [String(r.id), r]));
  if (isAdminRole(rolesById.get(String(target.roll_id)))) return fail(409, "already_admin", "That account already has an admin role.");
  const role = rolesById.get(String(rollId));
  if (!isAdminRole(role)) return fail(400, "validation", "Choose one of the admin roles.", { field: "roll_id" });

  if (!(await mayManage(admin, [role]))) return outsideRole();
  if (String(target.emailverification) !== "1") return fail(409, "unverified", "This account needs a verified email before it can receive admin access.", { field: "user_id" });
  const [updated] = await models.User.update({ roll_id: role.id }, {
    where: { id: target.id, active: "1", emailverification: "1", is_deleted: target.is_deleted, roll_id: target.roll_id },
  });
  if (!updated) return fail(409, "changed", "That account has changed. Please check the account and try again.", { field: "user_id" });
  await log.writeActivity({
    user: admin.user,
    logType: "Admin access granted",
    description: `Account ${target.id} given the role “${role.name}”`,
    oldData: { roll_id: target.roll_id },
    newData: { roll_id: role.id },
  });
  const fresh = await loadAdminTarget(target.id);
  return ok(`Account ${target.id} is now ${role.name}. They sign in with their own SniffSpace email and password.`, "admin_granted", adminRow(fresh, rolesById, revealed ? await identity.lookup([fresh.id], { exact: true }) : null, revealed), 201);
};

/** Take admin access away: back to the customer role, sessions ended. Never deletes the account. */
const revokeAdmin = async (id, admin) => {
  const target = await loadAdminTarget(id);
  const roles = await allRoles();
  const rolesById = new Map(roles.map((r) => [String(r.id), r]));
  const currentRole = target && rolesById.get(String(target.roll_id));
  if (!target || !isAdminRole(currentRole)) return fail(404, "not_found", "That admin user does not exist.");
  if (String(target.id) === String(admin.id)) return fail(409, "self_change", "You cannot remove your own admin access.");
  if (currentRole.access_type === "all" && String(target.active) === "1" && (await activeFullAccessAdmins(null, target.id)) === 0) {
    return fail(409, "last_full_access", "This is the last active full-access administrator. Give someone else full access first.");
  }
  if (!(await mayManage(admin, [currentRole]))) return outsideRole();
  const customerRole = roles.find((r) => r.access_level === "front");
  if (!customerRole) return fail(500, "system_error", "The customer role could not be found.");

  await models.User.update({ roll_id: customerRole.id }, { where: { id: target.id } });
  await endAdminSessions(target.id);
  await log.writeActivity({
    user: admin.user,
    logType: "Admin access removed",
    description: `Admin access removed from account ${target.id} (${target.email || "no email"}); moved to “${customerRole.name}”`,
    oldData: { roll_id: target.roll_id },
    newData: { roll_id: customerRole.id },
  });
  return ok("Admin access has been removed. The account itself is unchanged.", "admin_revoked", { id: target.id });
};

/** Ends this admin's sessions in the new admin (rows it created); the old admin's rows are left alone. */
const endAdminSessions = async (userId) => {
  const open = await models.UserAuth.findAll({ where: { user_id: userId, islogout: 0 }, attributes: ["id", "twofa_key"], raw: true });
  const ours = open.filter((r) => String(r.twofa_key || "").startsWith("node-admin:")).map((r) => r.id);
  if (ours.length) await models.UserAuth.update({ islogout: 1, logout_time: siteNow() }, { where: { id: ours } });
  return ours.length;
};

const signOutEverywhere = async (id, admin) => {
  const target = await loadAdminTarget(id);
  const role = target && await models.Roll.findByPk(target.roll_id);
  if (!isAdminRole(role)) return fail(404, "not_found", "That admin user does not exist.");
  if (!(await mayManage(admin, [role]))) return outsideRole();
  const ended = await endAdminSessions(target.id);
  await log.writeActivity({ user: admin.user, logType: "Admin sessions ended", description: `${ended} admin session(s) of account ${target.id} ended` });
  return ok(ended ? `${ended} ${ended === 1 ? "session has" : "sessions have"} been ended.` : "There were no open sessions.", "sessions_ended", { ended });
};

module.exports = {
  listRoles,
  getRole,
  createRole,
  updateRole,
  deleteRole,
  listAdmins,
  candidates,
  verification,
  createAdmin,
  updateAdmin,
  grantAdmin,
  revokeAdmin,
  signOutEverywhere,
  endAdminSessions,
  ADMIN_SORTS,
  PERMISSION_SET,
};
