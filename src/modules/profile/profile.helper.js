// The signed-in admin's own profile - old myAdmin's "update profile" (mod_user update_profile,
// UserModel::saveProfile) with the owner's design of 26 Nov 2026:
//   - name, username, phone, fax, address, suburb, state, country and postcode are saved to the
//     admin's dtm_user row, as the old page saved them - no access code needed;
//   - surname, mobile and a new password live in the sign-in service (Laravel updateUserProfile)
//     and change only once this session has entered its access code; dtm_user then gets the
//     app's MASKED copies of the surname and mobile (as the customer edit writes them);
//   - the email is shown but never changed here.
// Laravel is written first; if the main row then fails, Laravel's previous values are put back
// (a new password cannot be taken back, and the answer says so).
const { queries } = require("./profile.queries");
const { RULE_LIMITS } = require("./profile.validator");
const { identity } = require("../../services/identity.service");
const log = require("../../helpers/log.helper");
const session = require("../auth/auth.session");
const identityAccess = require("../../services/identity-access.service");
const { passwordProblem } = require("../../helpers/password-policy.helper");
const { normaliseMobile, sameNumber, mobileVariants, maskName, maskPhone } = require("../customers/customers.edit");

const ok = (message, type, data) => ({ status: "1", code: 200, type, message, data });
const fail = (code, type, message, data = null) => ({ status: "0", code, type, message, data });

/* The columns the old page saved, in the form's order. */
const LOCAL = Object.freeze(["firstname", "username", "phone", "fax", "address", "suburb", "state", "country", "postcode"]);
const LABELS = Object.freeze({
  firstname: "Name",
  lastname: "Surname",
  username: "Username",
  phone: "Phone",
  mobile: "Mobile",
  fax: "Fax",
  address: "Address",
  suburb: "Suburb",
  state: "State",
  country: "Country",
  postcode: "Postcode",
  password: "Password",
});
const LOCKED = new Set(["locked", "access_ended"]);

/* ---------- the limits: the page's own rule, or the real column when that is smaller ---------- */

let cachedLimits = null;
const limits = async () => {
  if (cachedLimits) return cachedLimits;
  const out = { ...RULE_LIMITS };
  try {
    for (const column of await queries.columns()) {
      const max = column.max === null || column.max === undefined ? null : Number(column.max);
      /* The password is never stored in dtm_user by this page (the sign-in service keeps a hash), so that column's size is not its limit. */
      if (max && column.name !== "password" && out[column.name] !== undefined) out[column.name] = Math.min(out[column.name], max);
    }
    cachedLimits = out; // a schema does not change while the server runs
  } catch (error) {
    console.error("[profile] dtm_user's column sizes could not be read:", error.message);
  }
  return out;
};
const _resetLimits = () => {
  cachedLimits = null;
};

/* What a log row may hold: the surname and mobile masked the app's way, never a password. */
const forLog = (field, value) => (value === "" || value === null || value === undefined ? "" : field === "lastname" ? maskName(value) : field === "mobile" ? maskPhone(value) : value);

const text = (value) => (value === null || value === undefined ? "" : String(value));

/** The page: the admin's own values, the countries and the limits. `revealed`: this session has entered its access code. */
const get = async (actor, revealed) => {
  const id = Number(actor.id);
  const u = await queries.one(id);
  if (!u || String(u.is_deleted) === "1") return fail(404, "not_found", "Your account could not be found.");
  const [countries, lim] = await Promise.all([queries.countries(), limits()]);

  let lookup = revealed ? await identity.lookup([id], { exact: true }) : null;
  let notice = null;
  if (lookup && !lookup.ok && LOCKED.has(lookup.reason)) {
    lookup = null; // the window ended in between: show the masked copies
    notice = "Enter your access code again to see your surname, email and mobile.";
  }
  const real = lookup && lookup.ok ? lookup.byId.get(id) : null;
  const state = !lookup ? "masked" : !lookup.ok ? "unavailable" : !real ? "missing" : real.unreadable ? "unreadable" : "ok";
  if (state === "unavailable") notice = "Your surname, email and mobile could not be loaded from the sign-in service right now.";
  if (state === "missing") notice = "Your account has no record in the sign-in service, so the surname, mobile and password cannot be changed here.";
  if (state === "unreadable") notice = "Your details in the sign-in service could not be read.";
  const shown = (field) => (state === "ok" ? text(real[field]) : state === "masked" ? text(u[field]) : null);

  return ok("Your profile", "admin_profile", {
    profile: {
      id,
      firstname: text(u.firstname),
      lastname: shown("lastname"),
      email: state === "ok" ? text(real.email) : text(u.email),
      username: text(u.username),
      phone: text(u.phone),
      mobile: shown("mobile"),
      fax: text(u.fax),
      address: text(u.address),
      suburb: text(u.suburb),
      state: text(u.state),
      country_id: Number(u.country) || 0,
      postcode: text(u.postcode),
      identity: state,
    },
    countries: countries.map((c) => ({ id: Number(c.id), name: text(c.country_name) })),
    limits: lim,
    identity_revealed: state !== "masked",
    notice,
  });
};

/**
 * Saves the admin's own profile.
 * @param {{id: number, user: object}} actor  the signed-in admin - the only row this can change
 * @param {object} body  checked by profile.validator.save
 * @param {boolean} revealed  this session has entered its access code
 */
const save = async (actor, body, revealed) => {
  const id = Number(actor.id);
  const u = await queries.one(id);
  if (!u || String(u.is_deleted) === "1") return fail(404, "not_found", "Your account could not be found.");

  /* The real columns may be smaller than the page's own rules. */
  const lim = await limits();
  for (const field of ["firstname", "lastname", "username", "phone", "fax", "address", "suburb", "state", "postcode"]) {
    if (typeof body[field] === "string" && body[field].length > lim[field]) {
      return fail(400, "validation", `${LABELS[field]} can be up to ${lim[field]} characters.`, { field });
    }
  }
  if (body.country_id !== undefined && Number(body.country_id) > 0 && !(await queries.countryExists(Number(body.country_id)))) {
    return fail(400, "validation", "Please choose a country from the list.", { field: "country_id" });
  }

  const next = {
    firstname: body.firstname,
    username: body.username,
    phone: body.phone,
    fax: body.fax,
    address: body.address,
    suburb: body.suburb,
    state: body.state,
    country: body.country_id === undefined ? undefined : Number(body.country_id),
    postcode: body.postcode,
  };
  const current = {
    firstname: text(u.firstname),
    username: text(u.username),
    phone: text(u.phone),
    fax: text(u.fax),
    address: text(u.address),
    suburb: text(u.suburb),
    state: text(u.state),
    country: Number(u.country) || 0,
    postcode: text(u.postcode),
  };
  const localChanges = LOCAL.filter((k) => next[k] !== undefined && String(next[k]) !== String(current[k]));

  /* Surname, mobile and password are the sign-in service's: they wait for the access code - and so does the
     rest of the form, so a save never half-happens. */
  const password = body.password || "";
  const wantsIdentity = body.lastname !== undefined || body.mobile !== undefined || password !== "";
  if (wantsIdentity && !revealed) {
    return fail(403, "identity_locked", "Enter your access code to change your surname, mobile or password. Nothing was changed.");
  }

  let real = null;
  const identityChanges = {};
  if (wantsIdentity) {
    const lookup = await identity.lookup([id], { exact: true });
    if (!lookup.ok) {
      return LOCKED.has(lookup.reason)
        ? fail(403, "identity_locked", "Enter your access code again to change your surname, mobile or password. Nothing was changed.")
        : fail(503, "identity_unavailable", "Your surname, mobile and password cannot be changed right now because the sign-in service could not be read. Nothing was changed. Try again shortly.");
    }
    real = lookup.byId.get(id) || null;
    if (!real) {
      return fail(409, "identity_missing", "Your account has no record in the sign-in service, so the surname, mobile and password cannot be changed there. Nothing was changed.");
    }
    if (real.unreadable) {
      return fail(503, "identity_unavailable", "Your details in the sign-in service could not be read, so the surname, mobile and password cannot be changed. Nothing was changed.");
    }
    if (body.lastname !== undefined && body.lastname !== text(real.lastname)) {
      if (body.lastname === "") return fail(400, "validation", "Please enter your surname.", { field: "lastname" });
      identityChanges.lastname = body.lastname;
    }
    if (body.mobile !== undefined) {
      const mobile = normaliseMobile(body.mobile);
      if (mobile === null) return fail(400, "validation", "Please enter a valid Australian phone number.", { field: "mobile" });
      if (mobile === "" && text(real.mobile)) return fail(400, "validation", "Please enter your mobile number.", { field: "mobile" });
      if (sameNumber(mobile, text(real.mobile)) === false) identityChanges.mobile = mobile;
    }
    if (password) {
      /* The form's rule saw only the form: here the admin's real surname and email are known as well. */
      const problem = passwordProblem(password, [body.firstname, current.firstname, body.username, current.username, body.lastname, real.firstname, real.lastname, real.email]);
      if (problem) return fail(400, "validation", problem, { field: "password" });
    }
  }
  const toLaravel = Object.keys(identityChanges).length > 0 || password !== "";
  if (!localChanges.length && !toLaravel) return fail(400, "validation", "Nothing has changed.");

  /* Laravel keeps a copy of the first name: when Laravel is written anyway, the new name goes too. */
  const laravelValues = { ...identityChanges };
  if (toLaravel && localChanges.includes("firstname")) laravelValues.firstname = next.firstname;
  for (const column of Object.keys(laravelValues)) {
    if (!identity.fits(column, laravelValues[column])) {
      return fail(400, "validation", `${LABELS[column]} is too long to store in the sign-in service. Please shorten it.`, { field: column });
    }
  }

  /* The app's duplicate-mobile rule, same message. */
  if (identityChanges.mobile) {
    const owners = await identity.mobileOwners(mobileVariants(body.mobile, identityChanges.mobile), id);
    if (!owners.ok) return fail(503, "identity_unavailable", "The mobile number could not be checked with the sign-in service right now. Nothing was changed. Try again shortly.");
    if (owners.ids.length) return fail(400, "validation", "Mobile number already linked to another account. Please use a different number.", { field: "mobile" });
  }

  /* Laravel first, then the main row; a failed main save puts Laravel back. */
  let written = null;
  if (toLaravel) {
    written = await identity.write(id, laravelValues, { password });
    if (!written.ok) {
      if (LOCKED.has(written.reason)) return fail(403, "identity_locked", "Enter your access code again to change your surname, mobile or password. Nothing was changed.");
      if (written.reason === "missing") return fail(409, "identity_missing", "Your account has no record in the sign-in service, so the surname, mobile and password cannot be changed there. Nothing was changed.");
      return fail(503, "identity_unavailable", "The sign-in service could not be updated right now. Nothing was changed. Try again shortly.");
    }
  }

  const fields = Object.fromEntries(localChanges.map((k) => [k, next[k]]));
  if (identityChanges.lastname !== undefined) fields.lastname = maskName(identityChanges.lastname);
  if (identityChanges.mobile !== undefined) {
    fields.mobile = maskPhone(identityChanges.mobile);
    fields.countrycode = "AU";
  }
  if (Object.keys(fields).length) {
    try {
      await queries.update(id, fields);
    } catch (error) {
      console.error(`[profile] save of admin ${id} failed after the sign-in service was written:`, error.message);
      const putBack = written ? await identity.restore(written) : true;
      if (password) {
        return fail(500, "server_error", "Your new password was saved, but your other changes could not be saved. Try saving them again.");
      }
      return fail(
        500,
        "server_error",
        putBack ? "The changes could not be saved. Nothing was changed. Try again." : `The changes could not be saved, and the sign-in service could not be put back. Please tell the developer (admin ${id}).`,
      );
    }
  }

  /* A new password ends this admin's other open sessions (and their access-code windows): a session someone else
     holds must not outlive it. Best effort - the password is already saved, so a failure here must not undo it. */
  if (password) {
    try {
      for (const ended of await session.endOtherSessions(id, actor.authId)) identityAccess.revoke(ended);
    } catch {
      console.error("[profile] The admin's other sessions could not be ended after a password change.");
    }
  }

  const changed = [...localChanges, ...["lastname", "mobile"].filter((k) => identityChanges[k] !== undefined), ...(password ? ["password"] : [])];
  const before = {};
  const after = {};
  for (const k of changed) {
    if (k === "password") continue; // never a value, not even masked
    before[k] = k === "lastname" || k === "mobile" ? forLog(k, real ? real[k] : "") : current[k];
    after[k] = k === "lastname" || k === "mobile" ? forLog(k, identityChanges[k]) : next[k];
  }
  const what = changed.map((k) => LABELS[k]).join(", ");
  await log.writeActivity({
    user: actor.user,
    logType: "Profile updated",
    description: `Admin ${id} updated their own profile: ${what}`,
    oldData: before,
    newData: after,
    changes: changed,
  });
  return ok(`Saved - ${what}.`, "admin_profile_saved", { changed });
};

module.exports = { get, save, LABELS, _resetLimits };
