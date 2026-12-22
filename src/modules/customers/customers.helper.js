// Customers: list, record, the account on/off switch (myAdmin's
// change_user_status), bulk activate / deactivate, CSV export, the messages a
// person was sent, and deletion in the app's own way.
//
// Verification is SHOWN, never changed here (owner decision 2026-10-24): in the
// new system a person verifies themselves - email at sign-up (code or Google /
// Apple / Facebook), mobile + ID + address together when they save their personal
// details (sniff-node verificationFlags.helper). "Verified" means all four flags
// '1', exactly the app's and the old admin's rule. myAdmin's per-flag switches and
// "Verify all" are deliberately not carried over.
// Same columns, same "0"/"1" strings the app's gates read, so a change takes
// effect on the customer's very next request (memory: admin edits reach Node).
//
// Email, mobile, surname and gender are the REAL values from the Laravel store
// (identity.service). The masked copies in dtm_user are never shown: when the
// real value cannot be read the field is null and the answer says why.
const { dayOrNull } = require("../../helpers/db-date.helper");
const { spaceTime } = require("../../helpers/space-time.helper");
const { searchWords } = require("../../helpers/search.helper");
const { queries } = require("./customers.queries");
const { registrationUrl } = require("./customers.overview");
const { futurePage } = require("./customers.upcoming");
const { CRON_TYPES, CRON_TYPE_IDS, typeLabel } = require("./customers.messages");
const laravel = require("../../services/laravel.service");
const { identity } = require("../../services/identity.service");
const { showsReal, isPending, listIdentity, listIdentityNotice } = require("../../helpers/list-identity.helper");
const { firstNamesOf, nameFor } = require("../../helpers/stored-names.helper");
const log = require("../../helpers/log.helper");
const { wallClock } = require("../../helpers/clock.helper");
const { positiveInt } = require("../../config/env");
const { addDays, STATES } = require("../dashboard/dashboard.helper");

const ok = (message, type, data) => ({ status: "1", code: 200, type, message, data });
const fail = (code, type, message, data = null) => ({ status: "0", code, type, message, data });

const SIGN_IN = Object.freeze({ "0": "Email code", "1": "Google", "2": "Facebook", "3": "Apple" });
const ACCOUNT = Object.freeze({ dog: "Dog owner", space: "Host", both: "Dog owner and host" });

/* The flags shown on the record, what each means, and what turning one off does.
   Only EDITABLE_FLAGS can be changed by an admin. */
const FLAGS = Object.freeze({
  active: { label: "Account", on: "Active", off: "Deactivated", offEffect: "They are signed out of the app and cannot sign in until reactivated." },
  emailverification: { label: "Email verified", on: "Verified", off: "Not verified", offEffect: "The app refuses sign-in for an account whose email is not verified." },
  mobileverification: { label: "Mobile verified", on: "Verified", off: "Not verified" },
  idverification: { label: "ID verified", on: "Verified", off: "Not verified" },
  isgreenidverified: { label: "Address verified (GreenID)", on: "Verified", off: "Not verified" },
});
const FLAG_COLUMNS = Object.freeze(Object.keys(FLAGS));
const EDITABLE_FLAGS = Object.freeze(["active"]);
const VERIFY_COLUMNS = Object.freeze(["mobileverification", "emailverification", "idverification", "isgreenidverified"]);

const IDENTITY_NOTICE = Object.freeze({
  not_configured: "Real email, mobile and surname are not set up yet (LARAVEL_BASE_URL in the admin's .env).",
  unreachable: "Real email, mobile and surname could not be loaded from the sign-in service right now. Try again shortly.",
});

const isVerified = (u) => VERIFY_COLUMNS.every((c) => String(u[c]) === "1");
const isDeleted = (u) => String(u.is_deleted) === "1";
const label = (u) => `Customer ${u.id}${u.firstname ? ` (${u.firstname})` : ""}`;

/**
 * CHANGE-2820 - real contact details only after an access code.
 * Without one, the screen shows the MASKED copies live itself stores, exactly as
 * the old admin's list does; `identity: "masked"` tells the screen to offer the
 * "Show real details" button.
 * @param {object} u         dtm_user row
 * @param {object} lookup    identity.lookup result for the page (null when hidden)
 * @param {boolean} revealed has this session entered an access code?
 */
const shape = (u, lookup, revealed = true) => {
  const real = revealed && lookup && lookup.ok ? lookup.byId.get(Number(u.id)) : null;
  const state = !revealed ? "masked" : !lookup || !lookup.ok ? "unavailable" : !real ? "missing" : real.unreadable ? "unreadable" : "ok";
  return {
    id: u.id,
    firstname: u.firstname || "",
    lastname: revealed ? (real ? real.lastname : null) : u.masked_lastname || "",
    email: revealed ? (real ? real.email : null) : u.masked_email || "",
    mobile: revealed ? (real ? real.mobile : null) : u.masked_mobile || "",
    identity: state,
    state: u.state || "",
    account_type: u.account_type || null,
    account_label: ACCOUNT[u.account_type] || "—",
    user_type: u.user_type === "1" ? "business" : "personal",
    sign_in: SIGN_IN[String(u.sso)] || "Email code",
    active: String(u.active) === "1" ? "1" : "0",
    deleted: isDeleted(u),
    deletion_permanent_at: u.deletion_permanent_at || null,
    verified: isVerified(u),
    flags: Object.fromEntries(VERIFY_COLUMNS.map((c) => [c, String(u[c]) === "1" ? "1" : "0"])),
    is_2fa_enable: String(u.is_2fa_enable) === "1" ? "1" : "0",
    newsletter: Number(u.newsletter_subscribe) === 1,
    profile_completed: Number(u.profile_completed) === 1,
    created_date: u.created_date || null,
    last_login_time: u.last_login_time || null,
  };
};

/* Hidden: the identity store is not even asked - nothing to leak, one less call. */
const identityFor = async (rows, opts, revealed = true) => (revealed ? identity.lookup(rows.map((r) => r.id), opts) : { ok: true, byId: new Map() });
const identityNotice = (lookup, revealed = true) => (!revealed || lookup.ok ? null : IDENTITY_NOTICE[lookup.reason] || IDENTITY_NOTICE.unreachable);

/** Validated query -> the filters buildWhere reads, with the search's id matches resolved. */
const toFilters = async (q, revealed = true) => {
  const filters = {
    status: q.status,
    user_status: q.user_status,
    space_status: q.space_status,
    verified: q.verified,
    account_type: q.account_type,
    user_type: q.user_type,
    sign_in: q.sign_in,
    two_fa: q.two_fa,
    newsletter: q.newsletter,
    state_spellings: q.state ? STATES[q.state] : null,
    joined_from: q.joined_from,
    joined_to_exclusive: q.joined_to ? addDays(q.joined_to, 1) : undefined,
    login_from: q.login_from,
    login_to_exclusive: q.login_to ? addDays(q.login_to, 1) : undefined,
    never_signed_in: q.never_signed_in === "1",
    search: q.search ? q.search.trim() : "",
  };
  let notice = null;
  // The hash is an explicit account lookup. Plain digits can occur anywhere in the account number.
  if (/^#\s*[1-9]\d{0,9}$/.test(filters.search)) {
    filters.account_id = Number(filters.search.slice(1).trim());
    return { filters, notice };
  }
  const words = searchWords(filters.search);
  const phone = /^[\d\s()+-]+$/.test(filters.search) && /[\s()+-]/.test(filters.search);
  if (!phone) filters.search = words.join(" ");
  const available = identity.available();
  /**
   * Finds customer IDs for one word without disclosing the contact values.
   *
   * @param {string} text - One word or a formatted phone number.
   * @returns {Promise<number[]>} Matching IDs even when only some sources answer.
   */
  const lookup = async text => {
    if (text.length < 2) return [];
    const found = available
      ? await identity.search(text, { names: true, bounded: true })
      : await laravel.searchUsers(text.toLowerCase());
    if (!found.ok || !available || found.partial) {
      notice = found.ok || words.length > 1
        ? "Some contact details could not be searched. Showing available matches."
        : "Search by email, mobile or surname is not available right now - showing matches by name and ID only.";
    }
    return found.ok ? found.ids : [];
  };
  if (!phone && words.length > 1) {
    // A name and an account fragment can belong to different columns on the same customer.
    const parts = await Promise.all(words.map(lookup));
    filters.search_words = words.map((word, i) => ({ word, ids: parts[i] }));
  } else if (filters.search.length >= 2) {
    const ids = await lookup(filters.search);
    if (ids.length || !notice) filters.search_ids = ids;
  }
  return { filters, notice };
};

/**
 * One page of customers. After the access code the page shows real details too, until the window ends (owner,
 * 4 Dec 2026), read as a list's are (identity.forList): a customer still being read - or every customer, when the
 * sign-in service cannot be read - keeps the masked copies for that moment.
 *
 * @param {object} q - The validated query.
 * @param {object} paging - parseListQuery's paging.
 * @param {boolean} [revealed=true] - The session has entered its access code.
 * @param {object|null} [access=null] - Approved overview fields, or null on the original list.
 * @returns {Promise<object>} The rows, paging, identity_revealed / identity_pending and any notice.
 */
const list = async (q, paging, revealed = true, access = null) => {
  const { filters, notice } = await toFilters(q, revealed);
  const { rows, total, summary } = await queries.list(filters, paging, access);
  const [lookup, details] = await Promise.all([
    revealed ? identity.forList(rows.map((r) => r.id)) : null,
    access ? queries.overviewDetails(rows, access) : null,
  ]);
  const row = (r) => (showsReal(revealed, lookup, r.id) ? shape(r, lookup, true) : { ...shape(r, null, false), identity: isPending(revealed, lookup, r.id) ? "pending" : "masked" });
  return {
    rows: rows.map(r => details ? { ...row(r), ...details.get(Number(r.id)) } : row(r)),
    ...(access ? { summary, registration_url: registrationUrl(access) } : {}),
    total,
    page: paging.page,
    perPage: paging.perPage,
    ...listIdentity(revealed, lookup),
    notice: [notice, rows.length ? listIdentityNotice(revealed, lookup) : null].filter(Boolean).join(" ") || null,
  };
};

/**
 * Refuses out-of-scope records before reading any visits.
 *
 * @param {number} id - The customer ID.
 * @param {object} query - The validated booking role, optional space and pagination.
 * @returns {Promise<object>} A page of visits or a missing record response.
 */
async function upcoming(id, query) {
  if (!await queries.upcomingScope(id, query)) return fail(404, "not_found", "That customer or space does not exist.");
  const result = await futurePage(id, query);
  if (!result) return fail(503, "too_slow", "There are too many visits to preview right now. Choose a single space or filter by date in Bookings.");
  return ok("Upcoming bookings", "customer_upcoming", result);
}

/**
 * Reads the two wallet balances of a user, each only for the side of the account that has one (the Users list's
 * rule): a guest wallet for a dog owner, a host wallet for a host, both for "Both".
 *
 * @param {object} u - The user row.
 * @returns {Promise<{guest_cents: number|null, host_cents: number|null}>} The balances in cents; null where the
 *   account has no such side.
 */
const walletsOf = async (u) => {
  const type = String(u.account_type || "");
  const [guest, host] = await Promise.all([
    ["dog", "both"].includes(type) ? queries.guestWalletCents(Number(u.id)) : null,
    ["space", "both"].includes(type) ? queries.walletBalanceCents(Number(u.id)) : null,
  ]);
  return { guest_cents: guest, host_cents: host };
};

/**
 * Builds one user's record.
 *
 * @param {number} id - The user id.
 * @param {boolean} [revealed=true] - Whether this session may see real contact details.
 * @param {boolean} [finance=false] - Whether the admin may read finance; only then the wallet balances are added
 *   (owner, 22 Dec 2026: the old admin showed them on the customer's page).
 * @returns {Promise<object>} The answer.
 */
const getOne = async (id, revealed = true, finance = false) => {
  const u = await queries.one(id);
  if (!u || u.access_level !== "front") return fail(404, "not_found", "That customer does not exist.");
  const [counts, lookup, wallets] = await Promise.all([queries.counts(id), identityFor([u], { exact: true }, revealed), finance ? walletsOf(u) : null]);
  const real = revealed && lookup.ok ? lookup.byId.get(Number(id)) : null;
  return ok("Customer", "customer", {
    customer: {
      ...shape(u, lookup, revealed),
      suburb: u.suburb || "",
      postcode: u.postcode || "",
      gender: real ? real.gender : null,
      business_name: u.business_name || "",
      abn: u.abn || "",
      profile_completed_at: u.profile_completed_at || null,
      updated_date: u.updated_date || null,
    },
    counts,
    ...(wallets ? { wallets } : {}),
    flag_meta: FLAGS,
    identity_revealed: revealed,
    notice: identityNotice(lookup, revealed),
  });
};

/** The account switch; refuses anything else (verification belongs to the customer). */
const setFlags = async (id, changes, actor, revealed = true) => {
  const u = await queries.one(id);
  if (!u || u.access_level !== "front") return fail(404, "not_found", "That customer does not exist.");
  if (isDeleted(u)) return fail(409, "deleted", "This account has been deleted. Its switches can no longer be changed.");

  const fields = {};
  for (const [column, value] of Object.entries(changes)) {
    if (!EDITABLE_FLAGS.includes(column)) continue;
    if (String(u[column]) !== value) fields[column] = value;
  }
  if (!Object.keys(fields).length) return fail(400, "validation", "Nothing has changed.");

  await queries.updateFlags(id, fields);
  const before = Object.fromEntries(Object.keys(fields).map((k) => [k, String(u[k])]));
  await log.writeActivity({
    user: actor.user,
    logType: "Customer updated",
    description: `${label(u)}: ${Object.entries(fields)
      .map(([k, v]) => `${FLAGS[k].label} ${v === "1" ? FLAGS[k].on : FLAGS[k].off}`)
      .join(", ")}`,
    oldData: before,
    newData: fields,
    changes: Object.keys(fields),
  });

  const fresh = await queries.one(id);
  const changedText = Object.entries(fields).map(([k, v]) => `${FLAGS[k].label}: ${v === "1" ? FLAGS[k].on : FLAGS[k].off}`);
  /* The switch answer carries the row again; masked unless this session has a code. */
  return ok(`Saved - ${changedText.join("; ")}.`, "customer_saved", shape(fresh, await identityFor([fresh], undefined, revealed), revealed));
};

/* ---------------- bulk actions ---------------- */

const BULK = Object.freeze({
  activate: { run: (id, actor) => setFlags(id, { active: "1" }, actor), done: "activated", same: "already active" },
  deactivate: { run: (id, actor) => setFlags(id, { active: "0" }, actor), done: "deactivated", same: "already deactivated" },
});

/** Runs one action on each chosen customer in turn; one failure never stops the rest. */
const bulk = async (action, ids, actor) => {
  const plan = BULK[action];
  const results = [];
  for (const id of ids) {
    let r;
    try {
      r = await plan.run(id, actor);
    } catch (error) {
      console.error(`[customers] bulk ${action} failed for ${id}:`, error.message);
      r = fail(500, "server_error", "Could not be saved. Try again.");
    }
    const unchanged = r.status === "0" && r.code === 400;
    results.push({ id, ok: r.status === "1", unchanged, message: r.status === "1" ? plan.done : unchanged ? plan.same : r.message });
  }
  const changed = results.filter((r) => r.ok).length;
  const unchanged = results.filter((r) => r.unchanged).length;
  const failed = results.length - changed - unchanged;
  const parts = [`${changed} ${plan.done}`];
  if (unchanged) parts.push(`${unchanged} ${plan.same}`);
  if (failed) parts.push(`${failed} not changed`);
  return ok(`${parts.join(", ")}.`, "customer_bulk", { action, changed, unchanged, failed, results });
};

/* ---------------- messages the person was sent ---------------- */

const PAGE = 25;
/* Sydney wall-clock as an ISO string, the form every screen time takes (shown as stored). */
const asWall = (sydneyText) => (sydneyText ? `${sydneyText.replace(" ", "T")}.000Z` : null);
const fromUtc = (value) => {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(`${String(value).replace(" ", "T")}Z`);
  return Number.isNaN(d.getTime()) ? null : asWall(wallClock(d));
};
const fromSydney = (value) => {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  return asWall(String(value).slice(0, 19));
};

const MESSAGE_READERS = {
  /* dtm_email_logs.createdAt is written by the new stack through a UTC connection. */
  email: async (id, before) =>
    (await queries.emails(id, before, PAGE + 1)).map((r) => ({
      id: Number(r.id),
      at: fromUtc(r.at),
      title: r.subject || "(no subject)",
      detail: typeLabel(r.email_type),
      status: r.status === "failed" ? "failed" : "sent",
      error: r.status === "failed" ? r.error_message || "" : "",
    })),
  sms: async (id, before) =>
    (await queries.sms(id, before, PAGE + 1)).map((r) => ({
      id: Number(r.id),
      at: fromUtc(r.at),
      title: typeLabel(r.sms_type) || "Text message",
      detail: r.message || "",
      status: r.status === "failed" ? "failed" : "sent",
      error: r.status === "failed" ? r.error_message || "" : "",
    })),
  /* dtm_user_notification.created_date is the old site's PHP clock: Sydney already. */
  cron: async (id, before) =>
    (await queries.cronMarkers(id, CRON_TYPE_IDS, before, PAGE + 1)).map((r) => {
      const t = CRON_TYPES[Number(r.type)];
      return {
        id: Number(r.id),
        at: fromSydney(r.at),
        space_time: spaceTime(r.at, r.linked_space_id || r.booking_time_zone ? r : null, "sydney"),
        title: t ? t.name : `Reminder (type ${r.type})`,
        detail: [t ? `${t.channel} · ${t.job}` : "", r.side === "host" ? "as the host" : "", Number(r.book_id) ? `booking ${r.book_id}` : ""].filter(Boolean).join(" · "),
        status: "sent",
        error: "",
      };
    }),
};

const messages = async (id, channel, before) => {
  const u = await queries.one(id);
  if (!u || u.access_level !== "front") return fail(404, "not_found", "That customer does not exist.");
  const rows = await MESSAGE_READERS[channel](id, before || null);
  const more = rows.length > PAGE;
  const page = more ? rows.slice(0, PAGE) : rows;
  return ok("Messages", "customer_messages", { channel, rows: page, next_before: more ? page[page.length - 1].id : null });
};

/* ---------------- CSV export ---------------- */

/* Stored Sydney wall-clock, written as stored. */
const wallText = (v) => {
  if (!v) return "";
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? "" : v.toISOString().slice(0, 19).replace("T", " ");
  return String(v).slice(0, 19);
};

const CSV_COLUMNS = [
  ["ID", (c) => c.id],
  ["First name", (c) => c.firstname],
  ["Surname", (c) => c.lastname],
  ["Email", (c) => c.email],
  ["Mobile", (c) => c.mobile],
  ["Suburb", (c) => c.suburb],
  ["State", (c) => c.state],
  ["Postcode", (c) => c.postcode],
  ["Account", (c) => (c.account_label === "—" ? "" : c.account_label)],
  ["Kind", (c) => (c.user_type === "business" ? "Business" : "Personal")],
  ["Business name", (c) => c.business_name],
  ["ABN", (c) => c.abn],
  ["Signs in with", (c) => c.sign_in],
  ["Status", (c) => (c.deleted ? "Deleted" : c.active === "1" ? "Active" : "Deactivated")],
  ["Fully verified", (c) => (c.verified ? "Yes" : "No")],
  ["Mobile verified", (c) => (c.flags.mobileverification === "1" ? "Yes" : "No")],
  ["Email verified", (c) => (c.flags.emailverification === "1" ? "Yes" : "No")],
  ["ID verified", (c) => (c.flags.idverification === "1" ? "Yes" : "No")],
  ["Address verified", (c) => (c.flags.isgreenidverified === "1" ? "Yes" : "No")],
  ["Email code at sign-in", (c) => (c.is_2fa_enable === "1" ? "On" : "Off")],
  ["Newsletter", (c) => (c.newsletter ? "Subscribed" : "Not subscribed")],
  ["Joined (Sydney time)", (c) => wallText(c.created_date)],
  ["Last sign-in (Sydney time)", (c) => wallText(c.last_login_time)],
];

/* Quotes every cell; a cell a spreadsheet would run as a formula gets a leading apostrophe. */
const csvCell = (value) => {
  let text = value === null || value === undefined ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
};
const csvLine = (cells) => `${cells.map(csvCell).join(",")}\r\n`;

/**
 * Checks before any byte is sent: a too-large export or an unreadable identity
 * store is refused with a normal JSON answer instead of a broken file.
 */
const prepareExport = async (q, revealed = true) => {
  const { filters, notice } = await toFilters(q, revealed);
  /* An export cannot show the screen's notice, so a search that could not run stops it - never a silently partial
     file. Every export is masked since 26 Nov 2026, so this now applies to all of them. */
  if (notice) return fail(503, "search_unavailable", notice);
  /* Hidden: the file carries the same masked values the screen shows, so the
     identity store is not needed and is not asked (the old admin's export is
     masked too - mod_user export_user writes the main row's own columns). */
  if (revealed && !identity.available()) return fail(503, "identity_unavailable", `The export was not started. ${IDENTITY_NOTICE.not_configured}`);
  const total = await queries.count(filters);
  const max = positiveInt(process.env.ADMIN_EXPORT_MAX_ROWS, 100000);
  if (total === 0) return fail(404, "empty", "No customers match these filters, so there is nothing to export.");
  if (total > max) {
    return fail(
      400,
      "too_many_rows",
      `${total.toLocaleString("en-AU")} customers match. An export can hold up to ${max.toLocaleString("en-AU")} - narrow the filters (for example a joined date range) and export in parts.`,
    );
  }
  return ok("Ready", "export_ready", { filters, total, ascending: q.sort === "id" && q.order === "asc", revealed });
};

/**
 * Streams the CSV in chunks (keyset on id). With an access code entered, each
 * chunk's real details are read from the Laravel store in one query, and if the
 * store stops answering midway the file ends with a line that says so rather
 * than carrying blanks. Without a code the file carries the same masked values
 * the screen shows.
 */
const writeExport = async (res, prepared, actor, isClosed) => {
  const { filters, total, ascending, revealed = true } = prepared.data;
  const chunk = positiveInt(process.env.ADMIN_EXPORT_CHUNK, 1000);
  res.write("﻿");
  res.write(csvLine(CSV_COLUMNS.map(([h]) => h)));
  let afterId = null;
  let written = 0;
  let stopped = null;
  while (!isClosed()) {
    const rows = await queries.exportChunk(filters, { afterId, ascending, limit: chunk });
    if (!rows.length) break;
    const lookup = await identityFor(rows, undefined, revealed);
    if (!lookup.ok) {
      stopped = IDENTITY_NOTICE[lookup.reason] || IDENTITY_NOTICE.unreachable;
      res.write(csvLine([`Export stopped after ${written} rows: ${stopped}`]));
      break;
    }
    for (const r of rows) {
      const c = { ...shape(r, lookup, revealed), suburb: r.suburb || "", postcode: r.postcode || "", business_name: r.business_name || "", abn: r.abn || "" };
      res.write(csvLine(CSV_COLUMNS.map(([, get]) => get(c))));
    }
    written += rows.length;
    afterId = rows[rows.length - 1].id;
    if (rows.length < chunk) break;
  }
  res.end();
  const cancelled = !stopped && isClosed() && written < total;
  // An audit may outlive the identity access window. Keep counts, never a typed name, email or phone.
  const { search, search_ids, search_words, account_id, ...safeFilters } = filters;
  await log.writeActivity({
    user: actor.user,
    logType: "Customers exported",
    description: `Customers exported to CSV with ${revealed ? "REAL" : "masked"} contact details: ${written} of ${total} rows${stopped ? " (stopped early)" : cancelled ? " (download cancelled)" : ""}`,
    newData: {
      filters: { ...safeFilters, searched: Boolean(search || account_id), search_ids: search_ids?.length, search_words: search_words?.length },
      rows: written, real_details: revealed,
    },
  });
  return written;
};

/* ---------------- deletion: the app's own concept, two speeds, and undo ---------------- */

const DAY_MS = 86400000;
const money = (cents) => `$${(cents / 100).toFixed(2)}`;
const dayText = (value) => {
  if (!value) return "";
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? String(value) : wallClock(d).slice(0, 10);
};

/**
 * What stands in the way of deleting: upcoming bookings (as guest or host) and an unpaid wallet. The other person on
 * each booking is named by the copy the booking keeps (a masked surname); after the access code they are named in
 * full (owner, 4 Dec 2026), read as a list's are - at most 20 people.
 *
 * @param {number} id - The customer.
 * @param {boolean} [revealed=false] - The session has entered its access code.
 * @returns {Promise<{bookings: object[], wallet_cents: number, identity_revealed: boolean, identity_pending: number}>} The blockers.
 */
const deletionBlockers = async (id, revealed = false) => {
  const [bookings, walletCents] = await Promise.all([queries.activeBookings(id), queries.walletBalanceCents(id)]);
  const otherOf = (b) => (Number(b.space_owner_id) === Number(id) ? Number(b.user_id) : Number(b.space_owner_id)) || null;
  const others = bookings.map(otherOf).filter(Boolean);
  const lookup = revealed && others.length ? await identity.forList(others) : null;
  const firstNames = lookup && lookup.ok ? await firstNamesOf(others) : new Map();
  return {
    bookings: bookings.map((b) => ({
      booking_id: b.booking_id,
      date: dayOrNull(b.booking_date),
      checkin_time: b.checkin_time || "",
      space_name: b.space_name || "",
      role: Number(b.space_owner_id) === Number(id) ? "host" : "guest",
      other_party: nameFor({ id: otherOf(b), stored: Number(b.space_owner_id) === Number(id) ? b.user_name : b.space_owner_name, revealed, lookup, firstNames }),
    })),
    wallet_cents: walletCents,
    ...listIdentity(revealed, lookup),
  };
};

const refusal = (blockers) => {
  if (blockers.bookings.length) {
    const n = blockers.bookings.length;
    return fail(
      409,
      "active_bookings",
      `This customer has ${n} upcoming booking${n === 1 ? "" : "s"}. Cancel ${n === 1 ? "it" : "them"} (or wait until ${n === 1 ? "it is" : "they are"} completed) before deleting the account.`,
      blockers,
    );
  }
  return fail(409, "unpaid_wallet_balance", `This host has an unpaid wallet balance of ${money(blockers.wallet_cents)}. Pay it out first, then delete the account.`, blockers);
};

/** GET .../deletion: everything the confirm dialog needs to explain what will happen. */
const deletionPreview = async (id, revealed = false) => {
  const u = await queries.one(id);
  if (!u || u.access_level !== "front") return fail(404, "not_found", "That customer does not exist.");
  const [blockers, graceDays, counts] = await Promise.all([deletionBlockers(id, revealed), queries.graceDays(), queries.counts(id)]);
  const state = isDeleted(u) ? (u.deletion_purged_at ? "purged" : "scheduled") : "active";
  return ok("Deletion check", "deletion_preview", {
    state,
    deletion_permanent_at: u.deletion_permanent_at || null,
    removal_day: u.deletion_permanent_at ? dayText(u.deletion_permanent_at) : null,
    grace_days: graceDays,
    can_delete: state !== "purged" && blockers.bookings.length === 0 && blockers.wallet_cents <= 0,
    blockers,
    will_remove: { dogs: counts.dogs.total, spaces: counts.spaces.total },
    /* People on the blocking bookings still being read: while above 0 the dialog asks again a moment later. */
    identity_pending: blockers.identity_pending,
  });
};

/**
 * mode "grace": deleted now, removed for good after the grace days (the app's own delete).
 * mode "now":   deleted now and due for removal at once - the app's clean-up (its purge
 *               job, or the person's next sign-in attempt) removes the data. Nothing is
 *               hard-deleted here, and no email, text or push is sent from here.
 */
const deleteCustomer = async (id, mode, actor, revealed = false) => {
  const u = await queries.one(id);
  if (!u || u.access_level !== "front") return fail(404, "not_found", "That customer does not exist.");
  if (u.deletion_purged_at) return fail(409, "purged", "This account has already been removed for good.");

  const blockers = await deletionBlockers(id, revealed);
  if (blockers.bookings.length || blockers.wallet_cents > 0) return refusal(blockers);

  const now = new Date();
  let permanentAt;
  if (isDeleted(u)) {
    if (mode !== "now") return fail(409, "already_scheduled", `This account is already deleted and will be removed for good on ${dayText(u.deletion_permanent_at)}.`);
    permanentAt = now;
    if (!(await queries.deleteNow(id, permanentAt))) return fail(409, "changed", "The account changed while you were looking. Reload and try again.");
  } else {
    permanentAt = mode === "now" ? now : new Date(now.getTime() + (await queries.graceDays()) * DAY_MS);
    if (!(await queries.scheduleDeletion(id, { requestedAt: now, permanentAt }))) {
      return fail(409, "changed", "The account changed while you were looking. Reload and try again.");
    }
    // Laravel keeps its own copy of the flag (the app mirrors it the same way). Best effort.
    const mirror = await laravel.updateUserStatus(id, { is_deleted: "1" });
    if (!mirror.ok) console.error(`[customers] Laravel is_deleted mirror did not confirm for ${id}: ${mirror.reason}`);
  }

  await log.writeActivity({
    user: actor.user,
    logType: "Customer deleted",
    description: mode === "now" ? `${label(u)} deleted - due for permanent removal now` : `${label(u)} deleted - permanent removal on ${dayText(permanentAt)}`,
    oldData: { is_deleted: String(u.is_deleted), deletion_permanent_at: u.deletion_permanent_at || null },
    newData: { is_deleted: "1", deletion_permanent_at: permanentAt.toISOString(), mode },
  });

  return ok(
    mode === "now"
      ? "The account is deleted and signed out. The app's next clean-up run removes its data for good."
      : `The account is deleted and signed out. It can be restored until ${dayText(permanentAt)}.`,
    "customer_deleted",
    { id, mode, deletion_permanent_at: permanentAt.toISOString(), removal_day: dayText(permanentAt) },
  );
};

const restoreCustomer = async (id, actor) => {
  const u = await queries.one(id);
  if (!u || u.access_level !== "front") return fail(404, "not_found", "That customer does not exist.");
  if (!isDeleted(u)) return fail(409, "not_deleted", "This account is not deleted.");
  if (u.deletion_purged_at) return fail(409, "purged", "This account has already been removed for good and cannot be restored.");
  if (!(await queries.restore(id))) return fail(409, "changed", "The account changed while you were looking. Reload and try again.");
  const mirror = await laravel.updateUserStatus(id, { is_deleted: "0" });
  if (!mirror.ok) console.error(`[customers] Laravel is_deleted mirror (restore) did not confirm for ${id}: ${mirror.reason}`);
  await log.writeActivity({
    user: actor.user,
    logType: "Customer restored",
    description: `${label(u)} restored before permanent removal`,
    oldData: { is_deleted: "1", deletion_permanent_at: u.deletion_permanent_at || null },
    newData: { is_deleted: "0", deletion_permanent_at: null },
  });
  return ok("The account is restored. They can sign in to the app again.", "customer_restored", { id });
};

module.exports = {
  list,
  upcoming,
  getOne,
  setFlags,
  bulk,
  messages,
  prepareExport,
  writeExport,
  deletionPreview,
  deleteCustomer,
  restoreCustomer,
  csvCell,
  FLAGS,
  FLAG_COLUMNS,
  EDITABLE_FLAGS,
  VERIFY_COLUMNS,
  BULK,
  SIGN_IN,
  shape,
};
