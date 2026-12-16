const { createHash, randomBytes, randomInt, timingSafeEqual } = require("node:crypto");
const Joi = require("joi");
const { sequelize } = require("../bootstrap/database");
const { siteNow } = require("../helpers/clock.helper");
const locks = require("../helpers/lock.helper");
const log = require("../helpers/log.helper");
const models = require("../models");
const { maskName, maskPhone, mobileVariants } = require("../modules/customers/customers.edit");
const { identity } = require("./identity.service");
const laravel = require("./laravel.service");
const guard = require("./send-guard.service");

const verificationFields = {
  email: Joi.string().trim().lowercase().max(191).email({ tlds: false }).required().messages({
    "string.empty": "Enter an email address.", "string.email": "Enter a valid email address.",
    "any.required": "Enter an email address.", "string.max": "An email address can have up to 191 characters.",
  }),
  challenge_id: Joi.string().pattern(/^[0-9a-f]{64}$/).required().messages({ "*": "Request an email code first." }),
  verification_code: Joi.string().pattern(/^\d{6}$/).required().messages({ "*": "Enter the six-digit email code." }),
};
const lifetime = 600;
const cooldown = 60;
const challenges = new Map();
const columns = ["state", "account_type", "user_type", "abn", "business_name", "newsletter_subscribe"];
const digest = value => createHash("sha256").update(value).digest();
const fail = (code, type, message, field) => ({ status: "0", code, type, message, data: field ? { field } : null });
const refused = () => fail(403, "permission", "You do not have permission to create this account.");
const unavailable = () => fail(503, "unavailable", "The sign-in service could not confirm this account. Please check before trying again.");
const duplicate = () => fail(409, "duplicate", "That email is already registered. Use the existing account.", "email");
const expired = () => fail(422, "verification", "Request a new email code for this account.", "challenge_id");

/**
 * Limits creation to an authorised session and a known account type.
 * @param {object} actor - Current session details.
 * @param {string} kind - Admin or customer.
 * @returns {boolean} Whether both required permissions are held.
 */
function allowed(actor, kind) {
  const permissions = kind === "customer" ? ["customers.view", "customers.create"] : kind === "admin" ? ["admins.view", "admins.edit"] : null;
  return Boolean(actor?.id && actor.authId && permissions?.every(key => actor.permissions?.includes(key)));
}

/**
 * Checks the exact encrypted email without disclosing any other contact details.
 * @param {string} email - Normalised email.
 * @returns {Promise<number|null>} Zero for absent, a matching id, or null on an ambiguous response.
 */
async function identityId(email) {
  const result = await laravel.client.postForm("/api/reactexistmail", { email });
  if (!result.ok || result.httpStatus !== 200) return null;
  const { status, flag, data, message } = result.body || {};
  if (String(status) === "0" && flag === "not" && message === "Email not found") return 0;
  const id = Number(data?.userid);
  return String(status) === "1" && flag === "exist" && Number.isSafeInteger(id) && id > 0 &&
    String(data.email).toLowerCase() === email ? id : null;
}

const delivery = {
  /**
   * Sends the new admin code only for an explicit verification request.
   * @param {string} email - The new address.
   * @param {string} code - Single-use code.
   * @returns {Promise<boolean>} Whether delivery was accepted.
   */
  async send(email, code) {
    if (guard.isBlocked()) return false;
    const subject = "Confirm your new SniffSpace admin account";
    const html = `<p>A SniffSpace administrator is creating a new admin account with this email address.</p>
      <p>Your verification code is <strong>${code}</strong>. It works once and expires in 10 minutes.</p>
      <p>Only provide this code to the administrator you asked to create your account. If you did not request this, ignore this email.</p>`;
    return (await laravel.sendEmail({ to: email, subject, html })).sent === true;
  },
};

/**
 * Issues a short-lived admin challenge bound to one session and email address.
 * @param {string} email - Validated address.
 * @param {object} actor - Session making the request.
 * @param {string} kind - Only admin creation uses a verification challenge.
 * @returns {Promise<object>} Challenge reference and duration, never the code.
 */
async function requestVerification(email, actor, kind) {
  if (kind !== "admin" || !allowed(actor, kind)) return refused();
  const now = Date.now();
  const key = digest(email).toString("hex");
  let count = 0;
  for (const [address, item] of challenges) {
    if (item.expires <= now) challenges.delete(address);
    else if (item.actorId === actor.id) count++;
  }
  const previous = challenges.get(key);
  if (count >= 20 || (previous && previous.sentAt + cooldown * 1000 > now)) {
    return fail(429, "rate_limited", "Please wait before requesting another email code.");
  }
  const challengeId = randomBytes(32).toString("hex");
  const code = String(randomInt(100000, 1000000));
  const item = {
    actorId: actor.id, authId: actor.authId, kind, sentAt: now, expires: now + lifetime * 1000,
    id: challengeId, proof: digest(challengeId + code), remaining: 5, ready: false,
  };
  // Reserve the address before awaiting the identity service so double clicks cannot send twice.
  challenges.set(key, item);
  try {
    const existing = await identityId(email);
    if (existing === null) return unavailable();
    if (existing) return duplicate();
    if (!await delivery.send(email, code)) {
      return fail(503, "delivery", "The verification email could not be sent. Please try again later.");
    }
    item.ready = true;
    return {
      status: "1", code: 200, type: "email_verification", message: "Verification code sent. It expires in 10 minutes.",
      data: { challenge_id: challengeId, expires_in_seconds: lifetime, resend_after_seconds: cooldown },
    };
  } catch {
    return unavailable();
  } finally {
    if (!item.ready && challenges.get(key) === item) {
      if (previous) challenges.set(key, previous);
      else challenges.delete(key);
    }
  }
}

/**
 * Checks and consumes a challenge synchronously, before any database operation.
 * @param {object} input - Validated creation form.
 * @param {object} actor - Current session.
 * @param {string} kind - Account type.
 * @returns {object|null} A validation error or null.
 */
function verify(input, actor, kind) {
  const key = digest(input.email).toString("hex");
  const item = challenges.get(key);
  if (!item?.ready || item.id !== input.challenge_id || item.authId !== actor.authId ||
      item.actorId !== actor.id || item.kind !== kind || item.expires <= Date.now() || !item.remaining) return expired();
  if (!timingSafeEqual(item.proof, digest(item.id + input.verification_code))) {
    item.remaining--;
    return item.remaining ? fail(422, "verification", "Check the six-digit email code and try again.", "verification_code") : expired();
  }
  challenges.delete(key);
  return null;
}

/**
 * Builds the masked contact for the operational database, including short addresses.
 * @param {string} email - Validated address.
 * @returns {string} An address with both local and domain text obscured.
 */
function maskedEmail(email) {
  const [name, host] = email.split("@");
  const dot = host.indexOf(".");
  const visible = Math.min(2, name.length - 1);
  return name.slice(0, visible) + "*".repeat(name.length - visible) + "@" +
    (dot > 1 ? host[0] : "") + "*".repeat(Math.max(1, dot - 1)) + host.slice(dot);
}

/**
 * Allocates an unused six-digit customer reference in the account transaction.
 * @param {object} transaction - Active database transaction.
 * @returns {Promise<string>} A fresh customer number.
 */
async function customerNumber(transaction) {
  for (let attempt = 0; attempt < 12; attempt++) {
    const number = String(randomInt(100000, 1000000));
    const [taken] = await sequelize.query("SELECT id FROM dtm_user WHERE customer_id = :number LIMIT 1", { replacements: { number }, transaction });
    if (!taken.length) return number;
  }
  throw new Error("Could not reserve a customer number.");
}

/**
 * Creates the encrypted identity and confirms the authoritative email-to-id mapping.
 * @param {number} id - New local user id.
 * @param {object} input - Validated creation details.
 * @param {number} frontId - The identity service uses a front role for password sign-in.
 * @param {boolean} admin - Whether to enrol a password for admin sign-in.
 * @returns {Promise<void>} Resolves after matching the new identity and any required admin proof.
 */
async function register(id, input, frontId, admin) {
  const result = await laravel.client.postForm("/api/register", {
    userid: id, signupFname: input.firstname, signupLname: input.lastname, signupEmail: input.email,
    mobile: admin ? "" : input.mobile, roll_id: frontId, sso: "0", ...(admin ? { signupPass: input.password } : {}),
  });
  if (!result.ok || result.httpStatus !== 200 || result.body?.status !== "success" ||
      String(result.body.data?.email).toLowerCase() !== input.email || await identityId(input.email) !== id) {
    throw new Error("Identity registration was not confirmed.");
  }
  // A staff-entered customer address remains unverified until the customer proves ownership.
  if (!admin) return;
  const verified = await laravel.client.postForm("/api/updateEmailVerification", { userid: id });
  if (!verified.ok || verified.httpStatus !== 200 || String(verified.body?.status) !== "1") {
    throw new Error("Identity verification was not confirmed.");
  }
}

/**
 * Creates a customer directly or an admin after email proof, with identity checks for both.
 * @param {object} input - Validated form data.
 * @param {object} actor - Authorised session.
 * @param {object} options - Account type, approved customer columns or admin role check.
 * @returns {Promise<object>} A response containing only the new account id on success.
 */
async function provisionAccount(input, actor, options) {
  const { kind, authoriseRole } = options;
  if (!allowed(actor, kind)) return refused();
  const admin = kind === "admin";
  if (admin && (!input.password || !input.roll_id || typeof authoriseRole !== "function")) return refused();
  for (const key of ["firstname", "lastname", "mobile"]) {
    if (input[key] && !identity.fits(key, input[key])) {
      return fail(422, "validation", "This value is too long to store securely. Please shorten it.", key);
    }
  }
  if (admin) {
    const invalid = verify(input, actor, kind);
    if (invalid) return invalid;
  }
  try {
    const keys = ["new-account:" + digest(input.email).toString("hex").slice(0, 50)];
    if (!admin) keys.push("new-mobile:" + digest(input.mobile).toString("hex").slice(0, 50));
    return await locks.withNamedLocks(keys, "This account is already being created.", async () => {
      const existing = await identityId(input.email);
      if (existing === null) return unavailable();
      if (existing) return duplicate();
      if (!admin) {
        const owners = await identity.mobileOwners(mobileVariants(input.mobile, input.mobile), null);
        if (!owners.ok) return fail(503, "identity_unavailable", "The mobile number could not be checked. Please try again later.", "mobile");
        if (owners.ids.length) return fail(409, "duplicate", "That mobile number is already linked to an account. Please use a different number.", "mobile");
      }
      const front = await models.Roll.findOne({ where: { access_level: "front" }, attributes: ["id"], order: [["id", "ASC"]] });
      if (!front) return unavailable();
      const now = siteNow();
      const roleId = admin ? input.roll_id : front.id;
      const result = await models.tx.run(async transaction => {
        if (admin) {
          const denied = await authoriseRole(input.roll_id, actor, transaction);
          if (denied) return denied;
        }
        const row = {
          firstname: input.firstname, lastname: input.lastname.length === 1 ? "*" : maskName(input.lastname),
          email: maskedEmail(input.email), customer_id: await customerNumber(transaction), created_date: now,
          roll_id: roleId, active: "1", is_deleted: "0", emailverification: admin ? "1" : "0", is_2fa_enable: admin ? "1" : "0", sso: "0",
          // The local NOT NULL column has no default. Credentials belong exclusively to the identity service.
          password: "",
          newsletter_subscribe: 0,
        };
        if (!admin) {
          // The completed profile records contact details only. Sign-in and security choices belong to the customer.
          Object.assign(row, {
            created_by: actor.id, countrycode: "AU", mobile: maskPhone(input.mobile), profile_completed: "1", profile_completed_at: now,
            mobileverification: "0", idverification: "0", isgreenidverified: "0", is_firstlogin: "0",
            two_fa_enabled: 0, two_fa_onboarding_status: "pending", biometric_onboarding_status: "pending",
          });
          for (const key of columns) if (options.columns?.[key] !== undefined) row[key] = options.columns[key];
        }
        const id = Number(await sequelize.getQueryInterface().bulkInsert("dtm_user", [row], { transaction }));
        if (!Number.isSafeInteger(id) || id <= 0) throw new Error("No account id.");
        await sequelize.query("UPDATE dtm_user SET accountid = :accountid WHERE id = :id", { replacements: { id, accountid: `100${id}` }, transaction });
        await register(id, input, front.id, admin);
        return { status: "1", code: 201, type: admin ? "admin_created" : "customer_created",
          message: admin ? "Admin user created. An email code is required at sign-in." : "Customer created.", data: { id } };
      });
      if (result.status === "1") {
        await log.writeActivity({ user: actor.user, logType: admin ? "Admin user created" : "Customer created",
          description: `Account ${result.data.id} created`, newData: { id: result.data.id, roll_id: roleId } });
      }
      return result;
    });
  } catch {
    // Never forward vendor exception details, SQL values or credentials to HTTP error logging.
    return unavailable();
  }
}

module.exports = { verificationFields, requestVerification, provisionAccount, delivery };
