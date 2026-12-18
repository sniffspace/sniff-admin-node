const { createHmac, timingSafeEqual } = require("node:crypto");
const { sequelize } = require("../bootstrap/database");
const { siteNow } = require("../helpers/clock.helper");
const locks = require("../helpers/lock.helper");
const models = require("../models");

const lifetime = 600;
const cooldown = 60;
const receiptMs = 24 * 60 * 60 * 1000;

/**
 * Binds private state to this installation and one operation without keeping a code or contact detail.
 * @param {string} purpose - Domain separator for this value.
 * @param {...unknown} values - Canonical fields in a fixed order.
 * @returns {string} Keyed digest, shared only by workers using the same session secret.
 */
function tag(purpose, ...values) {
  return createHmac("sha256", process.env.ADMIN_SESSION_SECRET)
    .update(JSON.stringify(["admin-provision:v1", purpose, ...values])).digest("base64url");
}

/**
 * Compares keyed digests without a prefix timing signal.
 * @param {string} actual - Previously issued tag.
 * @param {string} expected - Recomputed tag.
 * @returns {boolean} True for equal digests.
 */
function matches(actual, expected) {
  const received = Buffer.from(String(actual));
  const needed = Buffer.from(expected);
  return received.length === needed.length && timingSafeEqual(received, needed);
}

/**
 * Reads a bounded, signed collection for the intended purpose only.
 * @param {string} key - Scope of this collection.
 * @param {string} value - Authenticated JSON.
 * @returns {object[]} Records whose absolute expiry has not passed.
 */
function open(key, value) {
  const { entries, signature } = JSON.parse(value);
  if (!Array.isArray(entries) || !matches(signature, tag(key, entries))) {
    throw new Error("Account state could not be confirmed.");
  }
  return entries.filter(item => item.expires > Date.now());
}

/**
 * Signs the collection, including its location, before handing it to storage.
 * @param {string} key - Scope of the collection.
 * @param {object[]} entries - Active records.
 * @returns {string} Signed JSON.
 */
function seal(key, entries) {
  return JSON.stringify({ entries, signature: tag(key, entries) });
}

/**
 * Serialises short updates to the admin creation window. Never hold this lock while contacting a provider.
 * @param {Function} change - Synchronous update to active entries with a result to return.
 * @returns {Promise<object|null>} Result after durable storage, or a busy response.
 */
async function changeCodes(change) {
  // Rotation retires old codes without preventing a fresh request in the new session.
  const marker = "admin-create:v1:" + tag("namespace").slice(0, 16);
  return locks.withNamedLocks([marker], "Verification is busy. Please try again.", async () => {
    // The marker cannot be a sign-in email. No otp_verify row or login token is issued here.
    const row = await models.OtpSession.findOne({ where: { email: marker }, order: [["id", "DESC"]], raw: true });
    const active = row ? open(marker, row.logs) : [];
    const before = JSON.stringify(active);
    const result = change(active);
    if (JSON.stringify(active) === before) return result;
    const fields = {
      logs: seal(marker, active),
      expired_at: siteNow(new Date(Math.max(Date.now(), ...active.map(item => item.expires)))),
      status: active.length ? 0 : 1,
    };
    if (row) {
      const [count] = await models.OtpSession.update(fields, { where: { id: row.id, email: marker } });
      if (count !== 1) throw new Error("Verification could not be recorded.");
    } else {
      await models.OtpSession.create({ ...fields, email: marker, attempt: "0" });
    }
    return result;
  }, { timeoutSeconds: 2 });
}

/**
 * Builds a session-bound single-use challenge without storing the identifier or six-digit code.
 * @param {object} actor - Current user and session.
 * @param {string} email - Normalised destination.
 * @param {string} id - Random identifier returned to the browser.
 * @param {string} code - Code delivered only by email.
 * @returns {object} Opaque reservation.
 */
function challenge(actor, email, id, code) {
  const now = Date.now();
  return {
    owner: tag("owner", actor.id), address: tag("address", email),
    binding: tag("binding", actor.id, actor.authId, email, id),
    proof: tag("proof", id, code), remaining: 5, ready: false,
    sentAt: now, expires: now + lifetime * 1000,
  };
}

/**
 * Reserves the address before delivery. A replacement displaces any earlier challenge.
 * @param {object} item - New challenge.
 * @returns {Promise<object>} Previous item for failed delivery or a rate-limit response.
 */
function reserve(item) {
  return changeCodes(active => {
    const index = active.findIndex(value => value.address === item.address);
    const previous = active[index];
    if ((previous && previous.sentAt + cooldown * 1000 > Date.now()) ||
        active.filter(value => value.owner === item.owner).length >= 20 || (index === -1 && active.length >= 256)) {
      return { status: "0", code: 429, type: "rate_limited", message: "Please wait before requesting another email code.", data: null };
    }
    if (previous) active.splice(index, 1);
    active.push(item);
    return { previous };
  });
}

/**
 * Finalises only the current reservation, so a slow response cannot replace a newer code.
 * @param {object} item - Reserved challenge.
 * @param {object|undefined} previous - Former challenge to restore on delivery failure.
 * @param {boolean} ready - Whether delivery was confirmed.
 * @returns {Promise<boolean|object>} Whether the reservation was accepted or a busy response.
 */
function complete(item, previous, ready) {
  return changeCodes(active => {
    const index = active.findIndex(entry => entry.binding === item.binding);
    if (index < 0) return false;
    if (ready) active[index].ready = true;
    else if (previous?.ready && previous.expires > Date.now()) active[index] = previous;
    else active.splice(index, 1);
    return true;
  });
}

/**
 * Spends one failed attempt or consumes a correct proof before returning to the caller.
 * @param {object} input - Validated admin form.
 * @param {object} actor - Authorised administrator.
 * @returns {Promise<string|object>} A validation result or a busy response.
 */
function consume(input, actor) {
  return changeCodes(active => {
    const binding = tag("binding", actor.id, actor.authId, input.email, input.challenge_id);
    const index = active.findIndex(item => item.ready && matches(item.binding, binding));
    const item = active[index];
    if (!item || !item.remaining) return "expired";
    if (!matches(item.proof, tag("proof", input.challenge_id, input.verification_code))) {
      item.remaining--;
      return item.remaining ? "wrong" : "expired";
    }
    active.splice(index, 1);
    return "accepted";
  });
}

/**
 * Groups pending attempts into a fixed number of private rows, outside publicly readable config keys.
 * @param {string} email - Normalised address.
 * @returns {string} A two-digit bucket name shared by lock and persistence code.
 */
function bucket(email) {
  return "admin.reg.v1." + tag("namespace").slice(0, 16) + "." +
    Buffer.from(tag("address", email), "base64url").subarray(0, 1).toString("hex");
}

/**
 * Reads unresolved identity handovers, never adding a database row per account.
 * @param {string} key - Locked bucket.
 * @returns {Promise<object[]>} Authenticated records with a remaining recovery window.
 */
async function readPending(key) {
  const [[row]] = await sequelize.query(
    "SELECT config_value FROM dtm_configuration WHERE config_key = :key ORDER BY id DESC LIMIT 1",
    { replacements: { key } },
  );
  return row ? open(key, row.config_value) : [];
}

/**
 * Writes independently of the user transaction so a remote success remains recoverable after rollback.
 * @param {string} key - Locked bucket.
 * @param {object[]} entries - Only unresolved receipts, with no profile or credential fields.
 * @returns {Promise<void>} Resolves once the stored state is confirmed.
 */
async function writePending(key, entries) {
  const value = seal(key, entries);
  if (value.length > 1000) throw new Error("Registration recovery capacity reached.");
  await sequelize.query(
    "INSERT INTO dtm_configuration (config_name, config_key, config_value, created_date) VALUES ('Admin registration recovery', :key, :value, UTC_TIMESTAMP()) ON DUPLICATE KEY UPDATE config_value = :value",
    { replacements: { key, value } },
  );
  if (JSON.stringify(await readPending(key)) !== JSON.stringify(entries)) throw new Error("Registration state could not be stored.");
}

/**
 * Reconciles only an exact form previously submitted by this operator. Fresh admin proof is checked separately.
 * @param {string} email - Normalised address.
 * @param {object} actor - Administrator currently creating the account.
 * @param {string} kind - Requested account type.
 * @returns {Promise<object>} Pending handover and operations valid while holding the bucket lock.
 */
async function registration(email, actor, kind) {
  const key = bucket(email);
  const address = tag("address", email);
  const owner = tag("creator", actor.id, kind);
  const entries = await readPending(key);
  const receipt = entries.find(entry => entry.address === address);
  const other = entries.filter(entry => entry.address !== address);
  const owned = Boolean(receipt && matches(receipt.owner, owner));
  const fingerprint = (input, id, expires) => tag("profile", owner, address, id, expires, input.firstname, input.lastname,
    input.mobile, input.password, input.roll_id, input.account_type, input.user_type, input.state, input.abn,
    input.business_name, input.is_newsletter);
  return {
    receipt, owned,
    accepts: input => owned && matches(receipt.profile, fingerprint(input, receipt.id, receipt.expires)),
    reserve: (input, id) => {
      const expires = Date.now() + receiptMs;
      return writePending(key, [...other, { address, owner, id, expires, profile: fingerprint(input, id, expires) }]);
    },
    finish: () => writePending(key, other),
  };
}

module.exports = { challenge, reserve, complete, consume, registration, bucket, lifetime, cooldown };
