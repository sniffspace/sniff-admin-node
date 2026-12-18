// A person's real email, mobile, surname and gender, and their bank details, read and written
// through the SniffSpace encryption service's API using the same calls as myAdmin.
// As agreed on 26 November 2026, Node never connects to Laravel's database or holds an AES key.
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
// never one email per person - and a list's worth of people is refused before any call: a list
// reads through forList (kept per session, a few at a time - owner, 4 Dec 2026).
const laravel = require("./laravel.service");
const { createHash } = require("node:crypto");
const { normaliseSearch } = require("../helpers/pagination.helper");
const { select: timedSelect, boundedInt } = require("../modules/logs/logs.queries");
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

/* ---------------- lists and the filters' pickers (owner, 4 Dec 2026) ----------------
   "Real details are shown" holds everywhere until the window ends - lists and the pickers too, not only a record's
   own page - and a list must answer in milliseconds. The encryption service has no batch read: one getUserData per
   person, about 125 ms each on live, and each rewrites a token row in a table without an index, so reads at once
   queue on its lock - the lock the app's own reads wait on too. So, per signed-in session and its token:
   - a person read in this window is kept and not asked for again in it; a record page's fresh read refreshes the
     copy, an edit forgets the person in every session, and the window ending (Hide again, sign-out, a new code,
     the clock) drops everything read in it;
   - a list waits at most LIST_WAIT_MS for the people it has not seen and then answers, with the rest PENDING: their
     reads carry on, and the screen asks again a moment later, answered from what is kept;
   - at most READS_AT_ONCE reads run, the first of a token alone, so a token the service no longer takes costs one
     emailed code - never one per person;
   - the first failure ends the round; the next list request starts again with one read. */
const { positiveInt } = require("../config/env");
const LIST_WAIT_MS = positiveInt(process.env.ADMIN_IDENTITY_LIST_WAIT_MS, 300);
const READS_AT_ONCE = positiveInt(process.env.ADMIN_IDENTITY_READS_AT_ONCE, 3);
/* A page shows at most 100 rows of two people; anything beyond waits for the next request. */
const QUEUE_MAX = 250;
/* What one session keeps: thousands of people are a few hundred kilobytes; the oldest go first. */
const KEPT_MAX = 5000;

/** authId -> { token, people: Map<id, details|null>, queue: id[], reading: Set<id>, waiting: Map<id, {promise, resolve}>, proven, failed } */
const kept = new Map();

const detailsOf = (data) => ({ email: String(data.email || ""), lastname: String(data.lastname || ""), mobile: String(data.mobile || ""), gender: String(data.gender || ""), unreadable: false });

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

/** Lets go of whoever waits for this person (read, unknown, or no longer being read). */
const release = (k, id) => {
  const w = k.waiting.get(id);
  if (w) {
    k.waiting.delete(id);
    w.resolve();
  }
};

/** Stops a round: nothing queued is read, and every waiting list answers now. */
const endRound = (k) => {
  k.queue.length = 0;
  for (const id of [...k.waiting.keys()]) if (!k.reading.has(id)) release(k, id);
};

/** Drops what every ended window kept (its token gone or replaced) - so no decrypted detail outlives its window. */
const sweep = () => {
  for (const [authId, k] of kept) {
    const cred = access.credentials(authId);
    if (!cred || cred.token !== k.token) {
      kept.delete(authId);
      k.people.clear();
      endRound(k);
      for (const id of [...k.waiting.keys()]) release(k, id);
    }
  }
};
/* A window that ends with nobody looking is still forgotten within a minute. */
setInterval(sweep, 60_000).unref();

/** This session's kept people, made new for a new token. */
const keptFor = (s) => {
  sweep();
  let k = kept.get(s.authId);
  if (!k) {
    k = { token: s.token, people: new Map(), queue: [], reading: new Set(), waiting: new Map(), proven: false, failed: null };
    kept.set(s.authId, k);
  }
  return k;
};

/** Keeps one person's read (null = the service does not know them), newest last. */
const remember = (k, id, data) => {
  k.people.delete(id);
  k.people.set(id, data ? detailsOf(data) : null);
  while (k.people.size > KEPT_MAX) k.people.delete(k.people.keys().next().value);
};

/** Starts reads from the queue while the round allows: one until a read succeeds, then READS_AT_ONCE. */
const pump = (s, k) => {
  while (!k.failed && k.queue.length && k.reading.size < (k.proven ? READS_AT_ONCE : 1)) {
    const id = k.queue.shift();
    if (k.people.has(id) || k.reading.has(id)) continue;
    k.reading.add(id);
    readOne(s, id)
      .catch(() => ({ ok: false, reason: "unavailable" }))
      .then((r) => {
        k.reading.delete(id);
        /* The window ended while this read was out: keep nothing from it. */
        if (kept.get(s.authId) !== k) return release(k, id);
        if (r.ok) {
          k.proven = true;
          remember(k, id, r.data);
        } else {
          k.failed = r.reason || "unavailable";
          endRound(k);
        }
        release(k, id);
        pump(s, k);
      });
  }
};

/** Waits for the promises, but never longer than ms. */
const settleWithin = async (promises, ms) => {
  if (!promises.length) return;
  let timer;
  await Promise.race([Promise.all(promises), new Promise((resolve) => {
    timer = setTimeout(resolve, ms);
  })]);
  clearTimeout(timer);
};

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
 * @param {boolean} bounded - Apply the reporting deadline to this lookup.
 * @returns {Promise<object>} Matching customer IDs and private search availability.
 */
async function searchNames(term, bounded) {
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
  const body = "u.id FROM dtm_user u WHERE " + clauses.join(" AND ");
  const sql = bounded ? timedSelect(body, boundedInt(process.env.LIST_QUERY_TIMEOUT_MS, 750, 750)) : "SELECT " + body;
  const [rows] = await sequelize.query(sql, { replacements: bindings });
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
      console.error(`[identity] ${wanted.length} people asked for at once (at most ${MAX_READS}); a list reads through forList`);
      return { ok: false, reason: "too_many" };
    }
    const byId = new Map();
    for (const id of wanted) {
      const r = await readOne(s, id);
      if (!r.ok) return { ok: false, reason: r.reason };
      /* A record page always reads afresh; what it read also refreshes this session's list copy. */
      remember(keptFor(s), id, r.data);
      if (r.data) byId.set(id, detailsOf(r.data));
    }
    return { ok: true, byId };
  },

  /**
   * Real details for a list's or a picker's people, for a session that has entered its access code: the people
   * already read in this window at once, the others read a few at a time behind the answer (see "lists and the
   * filters' pickers" above).
   *
   * @param {number[]} list - The people on the page (repeats and blanks are ignored).
   * @param {{waitMs?: number}} [options] - How long to wait for people not read yet (default ADMIN_IDENTITY_LIST_WAIT_MS, 300).
   * @returns {Promise<{ok: true, byId: Map<number, object>, pending: Set<number>, unavailable?: string} | {ok: false, reason: string}>}
   *   byId: the people read (one the service does not know is in neither set); pending: still being read - ask again
   *   shortly; unavailable: why the rest could not be read this time (they are in neither set). ok false: nothing
   *   could be read - "locked" without the code.
   */
  async forList(list, { waitMs = LIST_WAIT_MS } = {}) {
    const wanted = ids(list);
    if (!wanted.length) return { ok: true, byId: new Map(), pending: new Set() };
    if (!available()) return { ok: false, reason: "not_configured" };
    const s = session();
    if (!s) return { ok: false, reason: "locked" };
    const k = keptFor(s);
    /* A round that failed is tried again by the next request, one read first. */
    if (k.failed && !k.reading.size) Object.assign(k, { failed: null, proven: false });
    const missing = wanted.filter((id) => !k.people.has(id));
    if (missing.length && !k.failed) {
      for (const id of missing) if (!k.waiting.has(id)) k.waiting.set(id, deferred());
      /* This page's people go first: an admin paging on does not wait behind the page left. */
      const queued = [...missing.filter((id) => !k.reading.has(id)), ...k.queue.filter((id) => !missing.includes(id))];
      k.queue = queued.slice(0, QUEUE_MAX);
      for (const id of queued.slice(QUEUE_MAX)) release(k, id);
      pump(s, k);
      await settleWithin(missing.map((id) => k.waiting.get(id)).filter(Boolean).map((w) => w.promise), waitMs);
    }
    if (kept.get(s.authId) !== k) return { ok: false, reason: "access_ended" };
    const byId = new Map();
    const pending = new Set();
    for (const id of wanted) {
      if (k.people.has(id)) {
        const d = k.people.get(id);
        if (d) byId.set(id, d);
      } else if (!k.failed) pending.add(id);
    }
    if (k.failed && !byId.size) return { ok: false, reason: k.failed };
    return k.failed ? { ok: true, byId, pending, unavailable: k.failed } : { ok: true, byId, pending };
  },

  /** Forgets one person in every session's list copy (their details were just changed). */
  forgetPerson(id) {
    for (const k of kept.values()) k.people.delete(Number(id));
  },

  /** Tests only: forgets every session's list copy. */
  _forgetAll() {
    for (const k of kept.values()) endRound(k);
    kept.clear();
  },

  /**
   * Finds exact contact matches or every name fragment without exposing anyone's contact details.
   *
   * @param {string} text - The search text.
   * @param {{names?: boolean, bounded?: boolean}} [options] - Multi-word matching and the reporting deadline.
   * @returns {Promise<{ok: true, ids: number[], more: false} | {ok: false, reason: string}>}
   */
  async search(text, { names = false, bounded = false } = {}) {
    const input = String(text || "").trim().replace(/\s+/g, " ");
    const normal = names ? normaliseSearch(input) : input;
    const byName = names && normal.length >= 2 && normal.length <= 100 && /\p{L}/u.test(normal);
    if (!byName && !available()) return { ok: false, reason: "not_configured" };
    const term = normal;
    if (term.length < 2) return { ok: true, ids: [], more: false };

    /* Every list request with a search asks this before any SQL runs, and the SAME term is
       asked again on each page, sort and filter change of that search. The answer is cached
       briefly and one term is only in flight once, so paging a search costs no extra calls. */
    // The exact contact lookup cannot find digits embedded in an email address.
    const numericFragment = names && /^\d{3,10}$/.test(term);
    const key = numericFragment ? "digits:" + term : byName ? (bounded ? "bounded-name:" : "name:") + term.toLowerCase() : "exact:" + term;
    return cachedSearch(key, async () => {
      if (byName) return searchNames(term, bounded);
      const [answers, fragment] = await Promise.all([
        Promise.all(searchVariants(term).map(variant => laravel.searchUsers(variant))),
        numericFragment ? cachedSearch("fragment:" + term, () => laravel.searchUserFragments(term)) : null,
      ]);
      const failed = answers.find((r) => !r.ok);
      if (failed && !fragment?.ok) return { ok: false, reason: failed.reason };
      const found = new Set(fragment?.ok ? fragment.ids : []);
      for (const r of answers) if (r.ok) for (const id of r.ids) found.add(id);
      return { ok: true, ids: [...found], more: false, ...(failed || (fragment && !fragment.ok) ? { partial: true } : {}) };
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
      /* A surname, email or mobile just changed, so which ids a search term matches changed too - and every list
         copy of this person is out of date. */
      searchCache.clear();
      identity.forgetPerson(id);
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
    if (back.result === "saved") {
      identity.forgetPerson(p.id);
      return true;
    }
    console.error(`[identity] putting the previous values back FAILED for ${p.id}: ${back.result}`);
    return false;
  },
};

module.exports = { identity, WRITABLE, encryptedLength, MAX_READS };
