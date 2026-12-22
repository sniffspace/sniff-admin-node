// Customer edit: the fields the app's own Personal Details screen edits (first
// name, surname, mobile, state, how they use SniffSpace, personal / business,
// ABN) plus myAdmin's business name, with the app's rules and wording.
//
// Where each value lives:
//   - main dtm_user: firstname (clear), lastname + mobile as the app's MASKED
//     copies (maskName / maskPhone), state, account_type, user_type, abn,
//     business_name, countrycode, updated_date, and myAdmin's updated_by +
//     admin_update_by_date;
//   - Laravel's dtm_user (oid = id): firstname, lastname, mobile, encrypted.
// Laravel is written first; if the main save then fails the previous Laravel
// values are put back, so the two stores never disagree.
//
// NOT done here, on purpose: verification. The app stamps mobile / ID / address
// verified when a person saves their own details; an admin edit never does
// (owner decision 2026-10-24: verification belongs to the customer).
const Joi = require("joi");
const { queries } = require("./customers.queries");
const { identity } = require("../../services/identity.service");
const log = require("../../helpers/log.helper");
const { siteNow } = require("../../helpers/clock.helper");
const { STATES } = require("../dashboard/dashboard.helper");

const ok = (message, type, data) => ({ status: "1", code: 200, type, message, data });
const fail = (code, type, message, data = null) => ({ status: "0", code, type, message, data });

/* ---------- the app's rules (sniff-node validator.js personalDetailsSchema), same wording ---------- */

const NAME_PATTERN = /^[A-Za-zÀ-ÖØ-öø-ÿ'’. -]+$/;
const NAME_HINT = "letters, spaces and ' - . characters";
const RESTRICTED_NAME_WORDS = new Set([
  "sniffspace", "support", "sniff", "space", "info", "sales", "admin", "asic",
  "gov", "government", "accounts", "account", "legal", "team", "action",
  "office", "official", "notification", "payment", "system", "tech",
  "finance", "bank", "card", "credit", "creditcard", "ceo", "cfo", "owner",
  "police", "sheriff", "acknowledgement", "administrator", "director",
  "super", "user", "superuser", "superadmin", "noreply", "console",
  "service", "services", "serviceuser", "verify", "verification",
  "maintenance", "mygov", "ato", "serviceaustralia", "australia",
  "centrelink", "centerlink", "medicare", "secure", "login", "refund",
  "care", "emergency", "immediate", "now", "dog", "rescue", "rspca", "test",
  "center",
]);
const RESTRICTED_NAME_EXCEPT = new Set(["pay", "bot", "ai", "now", "dog", "bank"]);
/* Free text (business name) uses the app's NARROW list: only words that pass something off as SniffSpace or an authority. */
const RESTRICTED_FREE_TEXT_WORDS = new Set([
  "sniffspace", "admin", "administrator", "superadmin", "superuser", "noreply",
  "moderator", "asic", "mygov", "ato", "serviceaustralia", "centrelink",
  "centerlink", "medicare", "rspca", "government",
]);

const restrictedWords = (value, list, except = new Set()) => {
  const seen = new Set();
  const found = [];
  for (const word of String(value || "").split(/[^a-z0-9]+/i).filter(Boolean)) {
    const lower = word.toLowerCase();
    if (list.has(lower) && !except.has(lower) && !seen.has(lower)) {
      seen.add(lower);
      found.push(word);
    }
  }
  return found;
};
const wordList = (words) => (words.length > 2 ? `${words.slice(0, 2).join(", ")}, etc` : words.join(", "));

const nameRule = (label, required) => {
  let rule = Joi.string()
    .trim()
    .max(50)
    .pattern(NAME_PATTERN)
    .custom((value, helpers) => {
      const words = restrictedWords(value, RESTRICTED_NAME_WORDS, RESTRICTED_NAME_EXCEPT);
      return words.length ? helpers.error("any.restrictedWord", { word: wordList(words) }) : value;
    });
  rule = required ? rule.min(1).required() : rule.allow("");
  return rule.messages({
    "string.empty": `Please enter the ${label.toLowerCase()}.`,
    "any.required": `Please enter the ${label.toLowerCase()}.`,
    "string.min": `${label} must be 1 to 50 characters.`,
    "string.max": `${label} must be 1 to 50 characters.`,
    "string.pattern.base": `${label} can only contain ${NAME_HINT}`,
    "any.restrictedWord": "“{{#word}}” is not allowed in a name. Please use a real name.",
  });
};

const schema = Joi.object({
  /* Empty is let through here and judged in updateCustomer, which knows the stored name: an account that
     never finished signing up has none, and its other details must still save (BUG-3632). */
  firstname: nameRule("First name", true).allow(""),
  lastname: nameRule("Surname", false),
  mobile: Joi.string().trim().max(20).pattern(/^[0-9+\-\s()]*$/).allow("").messages({
    "string.max": "Phone number is too long.",
    "string.pattern.base": "Please enter a valid phone number.",
  }),
  state: Joi.string().trim().uppercase().valid("", ...Object.keys(STATES)).messages({ "any.only": "Please select a state." }),
  account_type: Joi.string().valid("dog", "space", "both").required().messages({
    "any.only": "Please select a valid account type.",
    "any.required": "Please select how they use SniffSpace.",
  }),
  user_type: Joi.string().valid("1", "2").required().messages({
    "any.only": "Please select a valid user type.",
    "any.required": "Please select personal or business.",
  }),
  abn: Joi.when("user_type", {
    is: "1",
    then: Joi.string().trim().pattern(/^\d{11}$/).required().messages({
      "string.empty": "Please enter the 11-digit ABN number.",
      "any.required": "Please enter the 11-digit ABN number.",
      "string.pattern.base": "ABN must be exactly 11 digits.",
    }),
    otherwise: Joi.string().trim().allow("").max(11).pattern(/^\d*$/).messages({
      "string.max": "ABN must be 11 digits.",
      "string.pattern.base": "ABN must contain digits only.",
    }),
  }),
  business_name: Joi.when("user_type", {
    is: "1",
    then: Joi.string()
      .trim()
      .min(1)
      .max(100)
      .pattern(/^[^<>]*$/)
      .custom((value, helpers) => {
        const words = restrictedWords(value, RESTRICTED_FREE_TEXT_WORDS);
        return words.length ? helpers.error("any.restrictedWord", { word: wordList(words) }) : value;
      })
      .required()
      .messages({
        "string.empty": "Please enter the business name.",
        "any.required": "Please enter the business name.",
        "string.max": "Business name must be 1 to 100 characters.",
        "string.pattern.base": "Business name cannot contain the < or > characters.",
        "any.restrictedWord": "“{{#word}}” is not allowed here.",
      }),
    otherwise: Joi.string().trim().allow("").max(100),
  }),
}).messages({ "object.unknown": "“{{#key}}” cannot be changed here." });

/* ---------- the app's AU mobile rule (sniff-react lib/phone-number.ts, AU only) ---------- */

const AU_LOCAL = /^(?:0?[2378]\d{8}|0?4\d{8})$/;
/** The number the app would store for what was typed, or null when it is not a valid AU number. */
const normaliseMobile = (typed) => {
  const digits = String(typed || "").replace(/\D+/g, "");
  if (!digits) return "";
  const candidates = [digits];
  if (digits.startsWith("61") && digits.length > 2) candidates.push(digits.slice(2));
  return candidates.find((c) => AU_LOCAL.test(c)) || null;
};
/* "412345678", "0412345678" and "0412 345 678" are one number. */
const canonical = (value) => {
  const n = normaliseMobile(value);
  if (n === null) return String(value || "").replace(/\D+/g, "");
  return n && !n.startsWith("0") ? `0${n}` : n;
};
const sameNumber = (a, b) => canonical(a) === canonical(b);
/* Every spelling the same number may already be stored under (the app looks up typed + stripped). */
const mobileVariants = (typed, normalised) => {
  const local = normalised.startsWith("0") ? normalised : `0${normalised}`;
  const bare = local.slice(1);
  const spaced = /^04/.test(local) ? `${local.slice(0, 4)} ${local.slice(4, 7)} ${local.slice(7)}` : `${local.slice(0, 2)} ${local.slice(2, 6)} ${local.slice(6)}`;
  return [String(typed).trim(), normalised, local, bare, spaced, `61${bare}`, `+61${bare}`];
};

/* ---------- the app's masks (encryptionUserData.masking.helper) ---------- */

const maskName = (name = "") => {
  const value = String(name);
  return value.slice(0, 1) + "*".repeat(Math.max(value.length - 1, 0));
};
const maskPhone = (phone = "") => {
  const value = String(phone);
  if (value.length <= 4) return "*".repeat(value.length);
  return value.slice(0, 2) + "*".repeat(value.length - 4) + value.slice(-2);
};
/* What a log row may hold: names and numbers masked the app's way (dtm_log is read widely). */
const forLog = (field, value) => (value === "" || value === null || value === undefined ? "" : field === "lastname" ? maskName(value) : field === "mobile" ? maskPhone(value) : value);

const LABELS = Object.freeze({
  firstname: "First name",
  lastname: "Surname",
  mobile: "Mobile",
  state: "State",
  account_type: "Uses SniffSpace as",
  user_type: "Personal or business",
  abn: "ABN",
  business_name: "Business name",
});

const roles = (accountType) => ({ guest: accountType === "dog" || accountType === "both", host: accountType === "space" || accountType === "both" });

/**
 * @param {number} id
 * @param {object} body    already validated by `schema`
 * @param {{user: object, id: number}} actor
 */
const updateCustomer = async (id, body, actor) => {
  const u = await queries.one(id);
  if (!u || u.access_level !== "front") return fail(404, "not_found", "That customer does not exist.");
  if (String(u.is_deleted) === "1") return fail(409, "deleted", "This account has been deleted, so it can no longer be edited.");
  /* A stored first name cannot be emptied; an account stored without one keeps it until somebody types one. */
  if (body.firstname === "" && String(u.firstname || "").trim() !== "") return fail(400, "validation", "Please enter the first name.", { field: "firstname" });

  const lookup = await identity.lookup([id], { exact: true }); // compare with what the store holds NOW
  const real = lookup.ok ? lookup.byId.get(Number(id)) : null;

  /* What is actually changing. */
  const business = body.user_type === "1";
  const next = {
    firstname: body.firstname,
    state: body.state || "",
    account_type: body.account_type,
    user_type: body.user_type,
    abn: business ? body.abn : "",
    business_name: business ? body.business_name : "",
  };
  const current = {
    firstname: u.firstname || "",
    state: String(u.state || "").toUpperCase() === next.state ? next.state : u.state || "",
    account_type: u.account_type || "",
    user_type: String(u.user_type || "2"),
    abn: u.abn || "",
    business_name: u.business_name || "",
  };
  const localChanges = Object.keys(next).filter((k) => String(next[k]) !== String(current[k]));

  /* Surname, mobile and first name also live in Laravel; their real values are the Laravel ones.
     No access code in this session (or its window ended) -> they wait for the code: Laravel only
     takes a change with its token. Store not readable -> they cannot change. No Laravel row for
     this person -> nothing to change there. */
  const identityChanges = {};
  const touchesIdentity = Boolean(body.lastname) || Boolean(body.mobile) || localChanges.includes("firstname");
  if (touchesIdentity && !lookup.ok && (lookup.reason === "locked" || lookup.reason === "access_ended")) {
    return fail(403, "identity_locked", "Enter your access code to change the first name, surname or mobile. Nothing was changed.");
  }
  if (touchesIdentity && !lookup.ok) {
    return fail(503, "identity_unavailable", "The name and mobile cannot be changed right now because the sign-in service could not be read. Try again shortly.");
  }
  if (!real && (body.lastname || body.mobile)) {
    return fail(409, "identity_missing", "This customer has no record in the sign-in service, so the surname and mobile cannot be saved there. Nothing was changed.");
  }
  if (real) {
    if (body.lastname !== undefined && body.lastname !== (real.lastname || "")) {
      if (body.lastname === "") return fail(400, "validation", "Please enter the surname.", { field: "lastname" });
      identityChanges.lastname = body.lastname;
    }
    if (body.mobile !== undefined) {
      const mobile = normaliseMobile(body.mobile);
      if (mobile === null) return fail(400, "validation", "Please enter a valid Australian phone number.", { field: "mobile" });
      const stored = real.mobile || "";
      if (mobile === "" && stored) return fail(400, "validation", "Please enter the phone number.", { field: "mobile" });
      if (sameNumber(mobile, stored) === false) identityChanges.mobile = mobile;
    }
    if (localChanges.includes("firstname")) identityChanges.firstname = next.firstname;
  }

  if (!localChanges.length && !Object.keys(identityChanges).length) return fail(400, "validation", "Nothing has changed.");

  /* The encrypted value must fit Laravel's column (firstname is varchar(100) there). */
  for (const column of Object.keys(identityChanges)) {
    if (!identity.fits(column, identityChanges[column])) {
      return fail(400, "validation", `${LABELS[column]} is too long to store in the sign-in service. Please shorten it.`, { field: column });
    }
  }

  /* The app's rule: a role cannot be removed while an upcoming booking needs it. */
  if (localChanges.includes("account_type")) {
    const was = roles(current.account_type);
    const will = roles(next.account_type);
    if ((was.host && !will.host) || (was.guest && !will.guest)) {
      const upcoming = await queries.activeBookings(id);
      const asHost = upcoming.some((b) => Number(b.space_owner_id) === Number(id));
      const asGuest = upcoming.some((b) => Number(b.user_id) === Number(id));
      if (was.host && !will.host && asHost) {
        return fail(400, "validation", "They have an upcoming booking as a host. The Host option cannot be removed until that booking is completed or cancelled.", { field: "account_type" });
      }
      if (was.guest && !will.guest && asGuest) {
        return fail(400, "validation", "They have an upcoming booking as a guest. The Guest option cannot be removed until that booking is completed or cancelled.", { field: "account_type" });
      }
    }
  }

  /* The app's duplicate-mobile rule, same message. */
  if (identityChanges.mobile) {
    const owners = await identity.mobileOwners(mobileVariants(body.mobile, identityChanges.mobile), id);
    if (!owners.ok) return fail(503, "identity_unavailable", "The mobile number could not be checked with the sign-in service right now. Try again shortly.");
    if (owners.ids.length) return fail(400, "validation", "Mobile number already linked to another account. Please use a different number.", { field: "mobile" });
  }

  /* Laravel first, then the main row; a failed main save puts Laravel back. */
  let written = null;
  if (Object.keys(identityChanges).length) {
    written = await identity.write(id, identityChanges);
    if (!written.ok) {
      return written.reason === "missing"
        ? fail(409, "identity_missing", "This customer has no record in the sign-in service, so the name and mobile cannot be saved there. Nothing was changed.")
        : fail(503, "identity_unavailable", "The sign-in service could not be updated right now. Nothing was changed. Try again shortly.");
    }
  }

  const now = siteNow();
  const fields = Object.fromEntries(localChanges.map((k) => [k, next[k]]));
  if (identityChanges.lastname !== undefined) fields.lastname = maskName(identityChanges.lastname);
  if (identityChanges.mobile !== undefined) {
    fields.mobile = maskPhone(identityChanges.mobile);
    fields.countrycode = "AU";
  }
  Object.assign(fields, { updated_date: now, updated_by: actor.user.id, admin_update_by_date: now.slice(0, 16) });
  try {
    await queries.updateProfile(id, fields);
  } catch (error) {
    console.error(`[customers] edit of ${id} failed after the Laravel write:`, error.message);
    const putBack = written ? await identity.restore(written) : true;
    return fail(
      500,
      "server_error",
      putBack
        ? "The changes could not be saved. Nothing was changed. Try again."
        : "The changes could not be saved, and the sign-in service could not be put back. Please tell the developer (customer " + id + ").",
    );
  }

  const changed = [...localChanges, ...Object.keys(identityChanges).filter((k) => !localChanges.includes(k))];
  const before = {};
  const after = {};
  for (const k of changed) {
    const old = k === "lastname" || k === "mobile" ? (real ? real[k] : "") : current[k];
    const neu = k === "lastname" || k === "mobile" ? identityChanges[k] : next[k];
    before[k] = forLog(k, old);
    after[k] = forLog(k, neu);
  }
  await log.writeActivity({
    user: actor.user,
    logType: "Customer edited",
    description: `Customer ${id}${next.firstname ? ` (${next.firstname})` : ""} edited: ${changed.map((k) => LABELS[k]).join(", ")}`,
    oldData: before,
    newData: after,
    changes: changed,
  });

  return ok(`Saved - ${changed.map((k) => LABELS[k]).join(", ")}.`, "customer_edited", { id, changed });
};

module.exports = { schema, nameRule, updateCustomer, normaliseMobile, sameNumber, mobileVariants, maskName, maskPhone, restrictedWords, wordList, RESTRICTED_NAME_WORDS, RESTRICTED_NAME_EXCEPT, RESTRICTED_FREE_TEXT_WORDS, NAME_PATTERN, NAME_HINT };
