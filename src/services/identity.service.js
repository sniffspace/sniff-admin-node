// A person's real email, mobile, surname and gender, and their bank details, read and written
// through the SniffSpace encryption service's API - exactly the calls old myAdmin makes (owner,
// 26 Nov 2026: "jesa old me data aata tha encryption ka wese hi ... laravel ka db connect nahi
// hoga"). Node no longer connects to Laravel's database and holds no AES key.
//
//   read    getUserData        one person at a time, with the access-code token of the signed-in
//                              admin's OWN session (identity-access.service): without a code
//                              nothing real is read, as in myAdmin
//   search  searchguesthost    literal email or surname fragments; searchuser for exact mobile or identity checks
//   bank    getUserData+bankId one account at a time, after the code
//   edit    updateUserProfile  first name, surname, mobile and gender together (Laravel overwrites
//                              all four), after the code
//
// The session comes from the request (request-context.helper, set by requireAdmin), so no caller
// passes a token around. Reads are one at a time and capped per call: if Laravel stops accepting
// the token it emails the admin a new code, so the first such answer ends the window and stops -
// never one email per person - and a list's worth of people (lists stay masked, owner decision)
// is refused before any call.
const laravel = require("./laravel.service");
const { createHash } = require("node:crypto");
const { normaliseSearch } = require("../helpers/pagination.helper");
const access = require("./identity-access.service");
const requestContext = require("../helpers/request-context.helper");

/** The most people (or bank accounts) one call may read: a record page needs a few, a list none. */
const MAX_READS = 10;
/* The columns an edit writes, and the room each has in Laravel's dtm_user for the ENCRYPTED
   text (firstname varchar(100); lastname varchar(300) on live). A value whose ciphertext would
   not fit is refused instead of being cut, which would make it unreadable. */
const WRITABLE = Object.freeze({ firstname: 100, lastname: 300, mobile: 1000 });

/** The length Laravel stores for AESHelper::encrypt(text): AES-256-CBC (PKCS7) -> base64 -> base64 again. No key needed. */
const encryptedLength = (text) => {
  const bytes = Buffer.byteLength(String(text ?? ""), "utf8");
  const cipher = 16 * (Math.floor(bytes / 16) + 1);
  const once = 4 * Math.ceil(cipher / 3);
  return 4 * Math.ceil(once / 3);
};

const available = () => Boolean(String(process.env.LARAVEL_BASE_URL || "").trim());

/** The calling admin's session and Laravel token; null outside a signed-in request or before the code. */
const session = () => {
  const ctx = requestContext.current();
  if (!ctx || !ctx.authId) return null;
  const cred = access.credentials(ctx.authId);
  return cred ? { authId: ctx.authId, adminId: cred.adminId, token: cred.token } : null;
};

/** One getUserData read. Laravel moves its window on success, so ours moves too; a token it no longer accepts ends ours. */
const readOne = async (s, customerId, bankId = null) => {
  const answer = await laravel.getUserData({ adminId: s.adminId, customerId, token: s.token, bankId });
  if (answer.result === "verified") {
    access.touch(s.authId, s.token);
    return { ok: true, data: answer.data };
  }
  if (answer.result === "not_found") return { ok: true, data: null };
  if (answer.result === "code_sent") {
    access.revoke(s.authId);
    console.warn(`[identity] the encryption service no longer accepted admin ${s.adminId}'s access token and emailed a new code; real details are hidden again`);
    return { ok: false, reason: "access_ended" };
  }
  if (answer.result === "blocked") return { ok: false, reason: "sends_blocked" };
  return { ok: false, reason: answer.reason || answer.result };
};

const ids = (list) => [...new Set((list || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];

/* A number typed with spaces, brackets or the other prefix is the same mobile: searchuser only
   matches the exact stored text, so the usual spellings are each asked for. */
/* Remembered search answers: short, because an edit can change who a term matches, and the
   list's own debounce means a typing admin asks for several terms in a few seconds. */
const SEARCH_CACHE_MS = 60_000;
const SEARCH_CACHE_MAX = 200;
const searchCache = new Map(); // term (lower case) -> { at, ids }
const searchPending = new Map(); // term (lower case) -> Promise

/** Caches successful ID matches briefly and coalesces concurrent private lookups. */
async function cachedSearch(key, lookup) {
  const digest = createHash("sha256").update(key).digest("hex");
  const hit = searchCache.get(digest);
  if (hit && Date.now() - hit.at < SEARCH_CACHE_MS) return { ok: true, ids: [...hit.ids], more: false };
  const pending = searchPending.get(digest);
  if (pending) return pending;
  const work = lookup().then(result => {
    if (result.ok && !result.partial) {
      searchCache.set(digest, { at: Date.now(), ids: [...result.ids] });
      if (searchCache.size > SEARCH_CACHE_MAX) searchCache.delete(searchCache.keys().next().value);
    }
    return result;
  });
  searchPending.set(digest, work);
  try {
    return await work;
  } finally {
    searchPending.delete(digest);
  }
}

const searchVariants = (text) => {
  const t = String(text || "").trim();
  const out = [t];
  if (/^[\d\s()+-]+$/.test(t)) {
    const digits = t.replace(/[^\d+]/g, "");
    out.push(digits);
    if (/^0\d{9}$/.test(digits)) out.push(`+61${digits.slice(1)}`);
    if (/^\+61\d{9}$/.test(digits)) out.push(`0${digits.slice(3)}`);
    if (/^61\d{9}$/.test(digits)) out.push(`0${digits.slice(2)}`, `+${digits}`);
  }
  return [...new Set(out.filter(Boolean))];
};

/**
 * Matches every name fragment against the same customer. Only IDs leave this lookup.
 *
 * @param {string} term - Whitespace-normalised search.
 * @returns {Promise<object>} Matching customer IDs and private search availability.
 */
async function searchNames(term) {
  const words = [...new Set(term.toLowerCase().split(" "))];
  const bindings = {};
  let unavailable = false;
  const clauses = await Promise.all(words.map(async (word, i) => {
    bindings["part" + i] = "%" + word.replace(/[\\%_]/g, ch => "\\" + ch) + "%";
    const options = ["LOWER(u.firstname)", "LOWER(u.lastname)"].map(column => column + " LIKE :part" + i);
    if (available() && word.length >= 2 && /[\p{L}\p{N}]/u.test(word)) {
      let answer = await cachedSearch("fragment:" + word, () => laravel.searchUserFragments(word));
      if (!answer.ok) {
        unavailable = true;
        if (word.includes("@")) answer = await laravel.searchUsers(word);
      }
      const matched = answer.ids || [];
      if (matched.length) {
        bindings["ids" + i] = matched;
        options.push("u.id IN (:ids" + i + ")");
      }
    }
    return "(" + options.join(" OR ") + ")";
  }));
  const { sequelize } = require("../bootstrap/database");
  const [rows] = await sequelize.query("SELECT u.id FROM dtm_user u WHERE " + clauses.join(" AND "), { replacements: bindings });
  return { ok: true, ids: ids(rows.map(row => row.id)), more: false, ...(unavailable || !available() ? { partial: true } : {}) };
}

const identity = {
  /** True when the encryption service's address is set - the only setting this needs. */
  available,

  /**
   * Real details for a few people, read one at a time with this session's access-code token.
   * @param {number[]} list
   * @returns {Promise<{ok: true, byId: Map<number, {email: string, lastname: string, mobile: string, gender: string, unreadable: false}>} | {ok: false, reason: string}>}
   */
  async lookup(list) {
    const wanted = ids(list);
    if (!wanted.length) return { ok: true, byId: new Map() };
    if (!available()) return { ok: false, reason: "not_configured" };
    const s = session();
    if (!s) return { ok: false, reason: "locked" };
    if (wanted.length > MAX_READS) {
      console.error(`[identity] ${wanted.length} people asked for at once (at most ${MAX_READS}); a list must stay masked`);
      return { ok: false, reason: "too_many" };
    }
    const byId = new Map();
    for (const id of wanted) {
      const r = await readOne(s, id);
      if (!r.ok) return { ok: false, reason: r.reason };
      if (r.data) byId.set(id, { email: String(r.data.email || ""), lastname: String(r.data.lastname || ""), mobile: String(r.data.mobile || ""), gender: String(r.data.gender || ""), unreadable: false });
    }
    return { ok: true, byId };
  },

  /**
   * Ids whose WHOLE email, mobile or surname is the text - myAdmin's own search (no code needed).
   * @returns {Promise<{ok: true, ids: number[], more: false} | {ok: false, reason: string}>}
   */
  async search(text, { names = false } = {}) {
    const input = String(text || "").trim().replace(/\s+/g, " ");
    const normal = names ? normaliseSearch(input) : input;
    const byName = names && normal.length >= 2 && normal.length <= 100 && /\p{L}/u.test(normal);
    if (!byName && !available()) return { ok: false, reason: "not_configured" };
    const term = normal;
    if (term.length < 2) return { ok: true, ids: [], more: false };

    /* Every list request with a search asks this before any SQL runs, and the SAME term is
       asked again on each page, sort and filter change of that search. The answer is cached
       briefly and one term is only in flight once, so paging a search costs no extra calls. */
    const key = byName ? "name:" + term.toLowerCase() : "exact:" + term;
    return cachedSearch(key, async () => {
      if (byName) return searchNames(term);
      const answers = await Promise.all(searchVariants(term).map((variant) => laravel.searchUsers(variant)));
      const failed = answers.find((r) => !r.ok);
      if (failed) return { ok: false, reason: failed.reason };
      const found = new Set();
      for (const r of answers) for (const id of r.ids) found.add(id);
      const ids = [...found];
      return { ok: true, ids, more: false };
    });
  },

  /** Forgets the remembered search answers (an edit changes who a term matches). */
  forgetSearches() {
    searchCache.clear();
  },

  /** The same as search (kept for callers written before 26 Nov). */
  async findIds(text) {
    return identity.search(text);
  },

  /** Nothing to warm or forget any more: every read asks the encryption service. */
  warmSearch() {},
  forgetSearch() {},
  forget() {},
  clearCache() {},
  async close() {},

  /**
   * A person's bank accounts, one getUserData call per account (Laravel's bankid is our account row id), after the code.
   * @param {number} userId
   * @param {number[]} bankIds
   * @returns {Promise<{ok: true, byBankId: Map<number, object>} | {ok: false, reason: string}>}
   */
  async bankDetails(userId, bankIds) {
    if (!available()) return { ok: false, reason: "not_configured" };
    const s = session();
    if (!s) return { ok: false, reason: "locked" };
    const wanted = ids(bankIds);
    if (wanted.length > MAX_READS) return { ok: false, reason: "too_many" };
    const byBankId = new Map();
    for (const bankId of wanted) {
      const r = await readOne(s, Number(userId), bankId);
      if (!r.ok) return { ok: false, reason: r.reason };
      if (r.data) {
        /* Laravel adds the person's own details to the account; only the account is returned. */
        const { lastname: _l, email: _e, mobile: _m, gender: _g, id: _id, ...account } = r.data;
        byBankId.set(bankId, account);
      }
    }
    return { ok: true, byBankId };
  },

  /**
   * Saves a host account through the encryption service within an unlocked admin session.
   *
   * @param {number} userId - The verified host.
   * @param {number} bankId - A bank row owned by the host.
   * @param {object} fields - Validated bank details.
   * @param {boolean} creating - Whether the local row is new.
   * @returns {Promise<object>} The result and previous values needed if the main write fails.
   */
  async bankWrite(userId, bankId, fields, creating = false) {
    if (!session()) return { ok: false, reason: "locked" };
    let previous = null;
    if (!creating) {
      const current = await identity.bankDetails(userId, [bankId]);
      previous = current.ok && current.byBankId.get(bankId);
      if (!previous || !previous.account_number || !session()) return { ok: false, reason: "unavailable" };
    }
    const payload = { userid: userId, bankId, mode: creating ? "save" : "update" };
    for (const key of ["account_holder_name", "bank_name", "bsb_code", "account_number"]) payload[key] = fields[key];
    const response = await laravel.client.postForm("/api/saveBankData", payload);
    if (response.ok && String(response.body?.status) === "1") return { ok: true, userId, bankId, previous };
    // A timed-out response may follow a successful write. Read this one account before deciding.
    if (!response.ok) {
      const checked = await laravel.client.postForm("/api/getBankData", { userid: userId, bankId });
      const actual = checked.body?.result;
      if (checked.ok && actual && ["account_holder_name", "bank_name", "bsb_code", "account_number"].every(key => actual[key] === payload[key])) return { ok: true, userId, bankId, previous };
    }
    return { ok: false };
  },

  async bankUndo({ userId, bankId, previous }) {
    if (!previous) return false;
    const fields = { userid: userId, bankId, mode: "update" };
    for (const key of ["account_holder_name", "bank_name", "bsb_code", "account_number"]) fields[key] = previous[key];
    const restored = await laravel.client.postForm("/api/saveBankData", fields);
    return restored.ok && String(restored.body?.status) === "1";
  },

  /** Would this value, once Laravel encrypts it, fit its column? */
  fits(column, value) {
    return !Object.prototype.hasOwnProperty.call(WRITABLE, column) || encryptedLength(value) <= WRITABLE[column];
  },

  /**
   * Ids (other than `exceptId`) whose mobile is one of `variants` - the duplicate check before a save.
   * Fails CLOSED: "could not ask" stops the save.
   */
  async mobileOwners(variants, exceptId) {
    if (!available()) return { ok: false, reason: "not_configured" };
    const owners = new Set();
    for (const v of [...new Set((variants || []).map((x) => String(x).trim()).filter(Boolean))].slice(0, 6)) {
      const r = await laravel.searchUsers(v);
      if (!r.ok) return { ok: false, reason: r.reason };
      for (const id of r.ids) if (id !== Number(exceptId)) owners.add(id);
    }
    return { ok: true, ids: [...owners] };
  },

  /**
   * An edit of first name, surname and/or mobile, through updateUserProfile. Laravel writes all
   * four fields every time, so the ones not being changed are sent as they are now (surname,
   * mobile and gender from Laravel, the first name from our own dtm_user - Laravel does not give
   * it back). Returns what was there before, so a failed save can put it back exactly.
   * @param {number} id
   * @param {{firstname?: string, lastname?: string, mobile?: string}} values
   */
  async write(id, values, { password = "" } = {}) {
    if (!available()) return { ok: false, reason: "not_configured" };
    const s = session();
    if (!s) return { ok: false, reason: "locked" };
    const columns = Object.keys(values || {}).filter((c) => Object.prototype.hasOwnProperty.call(WRITABLE, c));
    /* A new password alone is still a write (the admin's own profile). */
    if (!columns.length && !password) return { ok: true, rows: 0, previous: null, columns };
    const current = await readOne(s, Number(id));
    if (!current.ok) return { ok: false, reason: current.reason };
    if (!current.data) return { ok: false, reason: "missing" };
    const row = await require("../models").User.findByPk(Number(id), { attributes: ["firstname"], raw: true });
    const previous = {
      id: Number(id),
      firstname: String((row && row.firstname) || ""),
      lastname: String(current.data.lastname || ""),
      mobile: String(current.data.mobile || ""),
      gender: String(current.data.gender || ""),
    };
    const next = { ...previous };
    for (const c of columns) next[c] = String(values[c] ?? "");
    const saved = await laravel.updateUserProfile({ adminId: s.adminId, token: s.token, customerId: Number(id), firstname: next.firstname, lastname: next.lastname, mobile: next.mobile, gender: next.gender, password });
    if (saved.result === "saved") {
      /* A surname, email or mobile just changed, so which ids a search term matches changed too. */
      searchCache.clear();
      return { ok: true, rows: 1, previous, columns };
    }
    if (saved.result === "access_expired") {
      access.revoke(s.authId);
      return { ok: false, reason: "access_ended" };
    }
    console.error(`[identity] updateUserProfile for ${id} failed: ${saved.result}${saved.reason ? ` (${saved.reason})` : ""}`);
    return { ok: false, reason: saved.result === "refused" ? "refused" : "unreachable" };
  },

  /** Puts back what write() replaced. True when it is back (or nothing was written). */
  async restore(written) {
    if (!written || !written.previous) return true;
    const s = session();
    if (!s) {
      console.error("[identity] putting the previous values back FAILED: no access-code token in this request");
      return false;
    }
    const p = written.previous;
    const back = await laravel.updateUserProfile({ adminId: s.adminId, token: s.token, customerId: p.id, firstname: p.firstname, lastname: p.lastname, mobile: p.mobile, gender: p.gender });
    if (back.result === "saved") return true;
    console.error(`[identity] putting the previous values back FAILED for ${p.id}: ${back.result}`);
    return false;
  },
};

module.exports = { identity, WRITABLE, encryptedLength, MAX_READS };
