// Bank accounts (host payout accounts): add, update, delete, make primary - the
// app's own rules and messages (sniff-node finance.helper addBank / editBank /
// deleteBank / setDefaultBank and validator addBankSchema):
//   - BSB exactly 6 digits, account number 6-10 digits, typed twice and equal,
//     account name and bank name up to 50 characters, no < or >;
//   - a host's first account is always the primary (payout) account;
//   - one primary at a time;
//   - the main table keeps only the app's MASKED copy (display_data) and an
//     empty method_data; the real details go to the Laravel store, encrypted.
// Same per-person lock name as the app ("withdraw-method:<id>"), so an admin
// change and the person's own change in the app can never interleave.
// Laravel is written first; a failed main save puts the Laravel row back.
const Joi = require("joi");
const { sequelize } = require("../../bootstrap/database");
const { queries } = require("./customers.queries");
const { identity } = require("../../services/identity.service");
const log = require("../../helpers/log.helper");
const { siteNow, utcNow } = require("../../helpers/clock.helper");
const { HOST_TYPES } = require("./customers.account");

const ok = (message, type, data) => ({ status: "1", code: 200, type, message, data });
const fail = (code, type, message, data = null) => ({ status: "0", code, type, message, data });

/* ---------- the app's rules and wording ---------- */

const NAME_MAX = 50;
const BSB_LENGTH = 6;
const ACCOUNT_MIN = 6;
const ACCOUNT_MAX = 10;
const ACCOUNT_MESSAGE = `Account number must be ${ACCOUNT_MIN}-${ACCOUNT_MAX} digits.`;

const textRule = (label) =>
  Joi.string()
    .trim()
    .max(NAME_MAX)
    .pattern(/^[^<>]*$/)
    .required()
    .messages({
      "string.empty": `Please enter the ${label.toLowerCase()}.`,
      "any.required": `Please enter the ${label.toLowerCase()}.`,
      "string.max": `${label} cannot be longer than ${NAME_MAX} characters.`,
      "string.pattern.base": `${label} cannot contain the < or > characters`,
    });

const schema = Joi.object({
  account_holder_name: textRule("Account holder name"),
  bank_name: textRule("Bank name"),
  bsb_code: Joi.string()
    .trim()
    .replace(/[\s-]/g, "")
    .length(BSB_LENGTH)
    .pattern(/^[0-9]+$/)
    .required()
    .messages({
      "string.empty": "Please enter the BSB code.",
      "any.required": "Please enter the BSB code.",
      "string.length": `BSB code must be ${BSB_LENGTH} digits.`,
      "string.pattern.base": "BSB code must contain digits only.",
    }),
  account_number: Joi.string().trim().min(ACCOUNT_MIN).max(ACCOUNT_MAX).pattern(/^[0-9]+$/).required().messages({
    "string.empty": "Please enter the account number.",
    "any.required": "Please enter the account number.",
    "string.min": ACCOUNT_MESSAGE,
    "string.max": ACCOUNT_MESSAGE,
    "string.pattern.base": "Account number must contain digits only.",
  }),
  confirm_account_number: Joi.string().trim().required().messages({
    "string.empty": "Please confirm the account number.",
    "any.required": "Please confirm the account number.",
  }),
  is_default: Joi.string().valid("0", "1").default("0").messages({ "any.only": "Something went wrong. Please try again." }),
})
  .custom((v, helpers) => (v.account_number === v.confirm_account_number ? v : helpers.message("Account number and confirm account number must match.")))
  .messages({ "object.unknown": "“{{#key}}” cannot be changed here." });

/* ---------- the app's masks (finance.helper maskBankData) ---------- */

const maskFirstLetter = (word) => (word.length <= 1 ? word : `${word[0]}${"*".repeat(word.length - 1)}`);
/* Only the first two words are kept, each masked after its first letter (live's own rule). */
const maskWord = (value) => {
  const text = String(value || "").trim();
  if (!text) return "";
  const parts = text.split(" ");
  return parts.length >= 2 ? `${maskFirstLetter(parts[0])} ${maskFirstLetter(parts[1])}` : maskFirstLetter(text);
};
const maskBankData = (d) => {
  const masked = {};
  const bsb = String(d.bsb_code || "").trim();
  if (bsb) masked.bsb_code = bsb.length >= 6 ? `${bsb.slice(0, 4)}**` : `${bsb.slice(0, Math.max(0, bsb.length - 2))}**`;
  if (d.bank_name) masked.bank_name = maskWord(d.bank_name);
  if (d.account_number) masked.account_number = `******${String(d.account_number).trim().slice(-4)}`;
  if (d.account_holder_name) masked.account_holder_name = maskWord(d.account_holder_name);
  return masked;
};

/* ---------- the per-person lock the app also takes ---------- */

const withPersonLock = async (id, work) => {
  const lockKey = `withdraw-method:${Number(id) || 0}`;
  const lockTx = await sequelize.transaction();
  let held = false;
  try {
    const [[row]] = await sequelize.query("SELECT GET_LOCK(:lockKey, 10) AS got", { replacements: { lockKey }, transaction: lockTx });
    held = Number(row && row.got) === 1;
    if (!held) return fail(409, "busy", "This customer's bank accounts are being changed right now. Try again in a moment.");
    return await work();
  } finally {
    if (held) await sequelize.query("SELECT RELEASE_LOCK(:lockKey)", { replacements: { lockKey }, transaction: lockTx }).catch(() => {});
    await lockTx.commit().catch(() => {});
  }
};

/* ---------- reads / writes on the main table ---------- */

const accountsOf = async (id, transaction) => {
  const [rows] = await sequelize.query("SELECT id, is_default FROM dtm_customer_withdraw_methods WHERE userid = :id AND method_code = 'bank' FOR UPDATE", {
    replacements: { id },
    transaction,
  });
  return rows;
};

const host = async (id) => {
  const u = await queries.one(id);
  if (!u || u.access_level !== "front") return { error: fail(404, "not_found", "That customer does not exist.") };
  if (String(u.is_deleted) === "1") return { error: fail(409, "deleted", "This account has been deleted, so its bank details can no longer be changed.") };
  if (!HOST_TYPES.includes(u.account_type)) return { error: fail(409, "not_host", "Bank details are for hosts. This customer uses SniffSpace as a dog owner only.") };
  return { u };
};

const who = (u) => `customer ${u.id}${u.firstname ? ` (${u.firstname})` : ""}`;
const STORE_DOWN = "The bank details could not be saved in the sign-in service right now. Nothing was changed. Try again shortly.";
const UNDO_FAILED = (id) => `The change could not be saved, and the sign-in service could not be put back. Please tell the developer (customer ${id}).`;

const addBank = async (id, body, actor) => {
  const { u, error } = await host(id);
  if (error) return error;
  if (!identity.available()) return fail(503, "identity_unavailable", STORE_DOWN);
  return withPersonLock(id, async () => {
    let created = null;
    let undo = null;
    try {
      const result = await sequelize.transaction(async (transaction) => {
        const existing = await accountsOf(id, transaction);
        const primary = existing.length === 0 || body.is_default === "1" ? "1" : "0";
        if (primary === "1") await sequelize.query("UPDATE dtm_customer_withdraw_methods SET is_default = '0', updated_date = :now WHERE userid = :id AND method_code = 'bank'", { replacements: { id, now: siteNow() }, transaction });
        const [inserted] = await sequelize.query(
          `INSERT INTO dtm_customer_withdraw_methods (userid, method_code, method_data, display_data, is_default, created_date, updated_date)
           VALUES (:id, 'bank', '', :display, :primary, :created, :updated)`,
          { replacements: { id, display: JSON.stringify(maskBankData(body)), primary, created: utcNow(), updated: siteNow() }, transaction },
        );
        created = { id: Number(inserted && typeof inserted === "object" ? inserted.insertId : inserted), primary };
        if (!created.id) throw new Error("no id returned for the new bank account");
        const written = await identity.bankWrite(id, created.id, body, true);
        if (!written.ok) throw Object.assign(new Error("store"), { code: "STORE" });
        undo = { kind: "write", ...written };
        return created;
      });
      await log.writeActivity({
        user: actor.user,
        logType: "Customer bank account added",
        description: `Bank account ${result.id} added for ${who(u)}${result.primary === "1" ? " (primary)" : ""}`,
        newData: { bank_id: result.id, is_default: result.primary },
      });
      return ok(result.primary === "1" ? "Bank account added. It is the primary account for payouts." : "Bank account added.", "bank_added", { id: result.id, is_default: result.primary });
    } catch (err) {
      if (err.code === "STORE") return fail(503, "identity_unavailable", STORE_DOWN);
      console.error(`[customers] add bank for ${id} failed`);
      if (undo && !(await identity.bankUndo(undo))) return fail(500, "server_error", UNDO_FAILED(id));
      return fail(500, "server_error", "The bank account could not be added. Nothing was changed. Try again.");
    }
  });
};

const updateBank = async (id, bankId, body, actor) => {
  const { u, error } = await host(id);
  if (error) return error;
  if (!identity.available()) return fail(503, "identity_unavailable", STORE_DOWN);
  return withPersonLock(id, async () => {
    const [[row]] = await sequelize.query("SELECT id, is_default, display_data FROM dtm_customer_withdraw_methods WHERE id = :bankId AND userid = :id AND method_code = 'bank'", { replacements: { id, bankId } });
    if (!row) return fail(404, "not_found", "That bank account does not exist for this customer.");
    const written = await identity.bankWrite(id, bankId, body);
    if (!written.ok) return fail(503, "identity_unavailable", STORE_DOWN);
    const makePrimary = body.is_default === "1" && String(row.is_default) !== "1";
    try {
      await sequelize.transaction(async (transaction) => {
        if (makePrimary) await sequelize.query("UPDATE dtm_customer_withdraw_methods SET is_default = '0', updated_date = :now WHERE userid = :id AND method_code = 'bank'", { replacements: { id, now: siteNow() }, transaction });
        await sequelize.query(
          `UPDATE dtm_customer_withdraw_methods SET display_data = :display, ${makePrimary ? "is_default = '1', " : ""}updated_date = :now WHERE id = :bankId AND userid = :id`,
          { replacements: { id, bankId, display: JSON.stringify(maskBankData(body)), now: siteNow() }, transaction },
        );
      });
    } catch (err) {
      console.error(`[customers] update bank ${bankId} failed`);
      if (!(await identity.bankUndo({ kind: "write", ...written }))) return fail(500, "server_error", UNDO_FAILED(id));
      return fail(500, "server_error", "The bank account could not be saved. Nothing was changed. Try again.");
    }
    await log.writeActivity({
      user: actor.user,
      logType: "Customer bank account updated",
      description: `Bank account ${bankId} of ${who(u)} updated${makePrimary ? " and made primary" : ""}`,
      oldData: { bank_id: bankId, is_default: String(row.is_default) },
      newData: { bank_id: bankId, is_default: makePrimary ? "1" : String(row.is_default) },
    });
    return ok(makePrimary ? "Bank account saved and made the primary account." : "Bank account saved.", "bank_updated", { id: bankId });
  });
};

const deleteBank = async (id, bankId, actor) => {
  const { u, error } = await host(id);
  if (error) return error;
  if (!identity.available()) return fail(503, "identity_unavailable", STORE_DOWN);
  return withPersonLock(id, async () => {
    const [[row]] = await sequelize.query("SELECT id, is_default, display_data FROM dtm_customer_withdraw_methods WHERE id = :bankId AND userid = :id AND method_code = 'bank'", { replacements: { id, bankId } });
    if (!row) return fail(404, "not_found", "That bank account does not exist for this customer.");
    const removed = await identity.bankDelete(id, bankId);
    if (!removed.ok) return fail(503, "identity_unavailable", STORE_DOWN);
    try {
      await sequelize.query("DELETE FROM dtm_customer_withdraw_methods WHERE id = :bankId AND userid = :id", { replacements: { id, bankId } });
    } catch (err) {
      console.error(`[customers] delete bank ${bankId} failed:`, err.message);
      if (!(await identity.bankUndo({ kind: "delete", removed: removed.removed }))) return fail(500, "server_error", UNDO_FAILED(id));
      return fail(500, "server_error", "The bank account could not be deleted. Nothing was changed. Try again.");
    }
    const [[left]] = await sequelize.query("SELECT COUNT(*) AS n FROM dtm_customer_withdraw_methods WHERE userid = :id AND method_code = 'bank'", { replacements: { id } });
    const wasPrimary = String(row.is_default) === "1";
    await log.writeActivity({
      user: actor.user,
      logType: "Customer bank account deleted",
      description: `Bank account ${bankId} of ${who(u)} deleted${wasPrimary ? " (it was the primary account)" : ""}`,
      oldData: { bank_id: bankId, is_default: String(row.is_default) },
    });
    const remaining = Number(left.n);
    return ok(
      wasPrimary && remaining ? "Bank account deleted. Choose which remaining account is primary, so payouts have somewhere to go." : wasPrimary ? "Bank account deleted. They have no bank account for payouts now." : "Bank account deleted.",
      "bank_deleted",
      { id: bankId, remaining, needs_primary: wasPrimary && remaining > 0 },
    );
  });
};

/* Live's makePrimary: only is_default changes; the bank details are not touched or re-sent. */
const makePrimary = async (id, bankId, actor) => {
  const { u, error } = await host(id);
  if (error) return error;
  return withPersonLock(id, async () => {
    const result = await sequelize.transaction(async (transaction) => {
      const rows = await accountsOf(id, transaction);
      const target = rows.find((r) => Number(r.id) === Number(bankId));
      if (!target) return "missing";
      if (String(target.is_default) === "1") return "already";
      const now = siteNow();
      await sequelize.query("UPDATE dtm_customer_withdraw_methods SET is_default = '0', updated_date = :now WHERE userid = :id AND method_code = 'bank' AND is_default = '1'", { replacements: { id, now }, transaction });
      await sequelize.query("UPDATE dtm_customer_withdraw_methods SET is_default = '1', updated_date = :now WHERE id = :bankId AND userid = :id", { replacements: { id, bankId, now }, transaction });
      return "done";
    });
    if (result === "missing") return fail(404, "not_found", "That bank account does not exist for this customer.");
    if (result === "already") return ok("This is already the primary account.", "bank_primary", { id: bankId });
    await log.writeActivity({
      user: actor.user,
      logType: "Customer bank account made primary",
      description: `Bank account ${bankId} of ${who(u)} made the primary account for payouts`,
      newData: { bank_id: bankId, is_default: "1" },
    });
    return ok("Primary account changed. Payouts now go to this account.", "bank_primary", { id: bankId });
  });
};

module.exports = { schema, addBank, updateBank, deleteBank, makePrimary, maskBankData, maskWord };
