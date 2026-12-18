const { createHash, randomBytes, randomInt } = require("node:crypto");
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
const state = require("./provisioning-state");
const columns = ["state", "account_type", "user_type", "abn", "business_name", "newsletter_subscribe"];
const digest = value => createHash("sha256").update(value).digest();
const fail = (code, type, message, field) => ({ status: "0", code, type, message, data: field ? { field } : null });
const refused = () => fail(403, "permission", "You do not have permission to create this account.");
const unavailable = () => fail(503, "unavailable", "The sign-in service could not confirm this account. Please check before trying again.");
const duplicate = () => fail(409, "duplicate", "That email is already registered. Use the existing account.", "email");
const pending = (admin) => fail(503, "registration_pending", admin
  ? "Sign-in registration needs confirmation. Request a new code and retry with the same details and password within 24 hours."
  : "Sign-in registration needs confirmation. Retry with the same details within 24 hours. If this continues, contact support.");
const mismatch = () => fail(409, "registration_conflict", "This registration needs review. Ask the original administrator to retry with the same details, or contact support.");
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
 * @param {object} [original] - Compare the registration fields with the authoritative mapping.
 * @returns {Promise<number|null>} Zero for absent, a matching id, or null on an ambiguous response.
 */
async function identityId(email, original) {
  const result = await laravel.client.postForm("/api/reactexistmail", { email });
  if (!result.ok || result.httpStatus !== 200) return null;
  const { status, flag, data, message } = result.body || {};
  if (String(status) === "0" && flag === "not" && message === "Email not found") return 0;
  if (original && (data?.lastname !== original.lastname ||
      (original.mobile && data.mobile !== original.mobile))) return null;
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
  const challengeId = randomBytes(32).toString("hex");
  const code = String(randomInt(100000, 1000000));
  const item = state.challenge(actor, email, challengeId, code);
  try {
    const reservation = await state.reserve(item);
    if (reservation.status === "0") return reservation;
    let delivered = false;
    try {
      const existing = await identityId(email);
      if (existing === null) return unavailable();
      if (existing) {
        const recovery = await state.registration(email, actor, kind);
        if (!recovery.owned || recovery.receipt.id !== existing || await models.User.findByPk(existing)) return duplicate();
      }
      delivered = await delivery.send(email, code);
      if (!delivered) return fail(503, "delivery", "The verification email could not be sent. Please try again later.");
      if (await state.complete(item, reservation.previous, true) !== true) return unavailable();
      return {
        status: "1", code: 200, type: "email_verification", message: "Verification code sent. It expires in 10 minutes.",
        data: { challenge_id: challengeId, expires_in_seconds: state.lifetime, resend_after_seconds: state.cooldown },
      };
    } finally {
      if (!delivered) await state.complete(item, reservation.previous, false);
    }
  } catch {
    return unavailable();
  }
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
 * @param {boolean} registered - An earlier identical attempt already registered this identity.
 * @returns {Promise<void>} Resolves after matching the new identity and any required admin proof.
 */
async function register(id, input, frontId, admin, registered) {
  if (!registered) {
    const result = await laravel.client.postForm("/api/register", {
      userid: id, signupFname: input.firstname, signupLname: input.lastname, signupEmail: input.email,
      mobile: admin ? "" : input.mobile, roll_id: frontId, sso: "0", ...(admin ? { signupPass: input.password } : {}),
    });
    if (!result.ok || result.httpStatus !== 200 || result.body?.status !== "success" ||
        String(result.body.data?.email).toLowerCase() !== input.email) {
      throw new Error("Identity registration was not confirmed.");
    }
  }
  if (await identityId(input.email, input) !== id) {
    throw new Error("Identity recovery was not confirmed.");
  }
  // A staff-entered customer address remains unverified until the customer proves ownership.
  if (!admin) return;
  const verified = await laravel.client.postForm("/api/updateEmailVerification", { userid: id });
  if (!verified.ok || verified.httpStatus !== 200 || String(verified.body?.status) !== "1") {
    throw new Error("Identity verification was not confirmed.");
  }
  // The update endpoint acknowledges execution even when no matching row changed.
  const check = await laravel.client.postForm("/api/checkemail", { email: input.email });
  if (!check.ok || check.httpStatus !== 200 || String(check.body?.status) !== "1" ||
      check.body.flag !== "exist" || String(check.body.data?.id) !== String(id) ||
      String(check.body.data?.emailverification) !== "1") {
    throw new Error("Verified identity could not be confirmed.");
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
  let attempted = false;
  try {
    if (admin) {
      const proof = await state.consume(input, actor);
      if (proof === "wrong") return fail(422, "verification", "Check the six-digit email code and try again.", "verification_code");
      if (proof !== "accepted") return proof?.status === "0" ? proof : expired();
    }
    const keys = ["new-account:" + digest(input.email).toString("hex").slice(0, 50), state.bucket(input.email)];
    if (!admin) keys.push("new-mobile:" + digest(input.mobile).toString("hex").slice(0, 50));
    return await locks.withNamedLocks(keys, "This account is already being created.", async () => {
      const recovery = await state.registration(input.email, actor, kind);
      const prior = recovery.receipt;
      if (prior && !recovery.accepts(input)) return mismatch();
      const existing = await identityId(input.email, prior && input);
      if (existing === null) return unavailable();
      if (!prior && existing) return duplicate();
      if (prior) {
        // Neither a different remote owner nor an occupied local primary key can ever be adopted.
        if (existing && prior.id !== existing) return mismatch();
        if (await models.User.findByPk(prior.id, { attributes: ["id"] })) {
          if (existing !== prior.id) return mismatch();
          await recovery.finish();
          return duplicate();
        }
      }
      if (!admin) {
        const owners = await identity.mobileOwners(mobileVariants(input.mobile, input.mobile), prior?.id ?? null);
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
        if (prior) row.id = prior.id;
        const insertedId = await sequelize.getQueryInterface().bulkInsert("dtm_user", [row], { transaction });
        const id = prior?.id ?? Number(insertedId);
        if (!Number.isSafeInteger(id) || id <= 0) throw new Error("No account id.");
        await sequelize.query("UPDATE dtm_user SET accountid = :accountid WHERE id = :id", { replacements: { id, accountid: `100${id}` }, transaction });
        if (!prior) await recovery.reserve(input, id);
        attempted = true;
        await register(id, input, front.id, admin, Boolean(existing));
        return { status: "1", code: 201, type: admin ? "admin_created" : "customer_created",
          message: admin ? "Admin user created. An email code is required at sign-in." : "Customer created.", data: { id } };
      });
      if (result.status === "1") {
        // A committed account stays successful even when a secondary service is unavailable.
        await recovery.finish().catch(() => console.warn("[account] Registration receipt cleanup pending."));
        await log.writeActivity({ user: actor.user, logType: admin ? "Admin user created" : "Customer created",
          description: `Account ${result.data.id} created`, newData: { id: result.data.id, roll_id: roleId } }).catch(() => console.warn("[account] Activity could not be recorded."));
      }
      return result;
    });
  } catch {
    // Never forward vendor exception details, SQL values or credentials to HTTP error logging.
    return attempted ? pending(admin) : unavailable();
  }
}

module.exports = { verificationFields, requestVerification, provisionAccount, delivery };
