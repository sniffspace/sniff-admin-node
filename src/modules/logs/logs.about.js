// What a log entry is ABOUT: the space, dog or booking it names, by name, with a link.
//
// dtm_log keeps one number for that (job_id) and never says what kind of record the number
// belongs to. Measured on the staging log (7 Dec 2026) the same column holds a space's row id,
// a space's published number, "300" + a space's row id, a dog's id, a booking's row id and a
// booking's code - sometimes two of them under one log type. So nothing here is guessed from
// the number: the kind comes from WHO WROTE the entry (the request field that carried the
// number, or the one controller that writes that type), and a name is shown and linked only
// when the record it points at can be proven. Anything else is shown as the number it is.
const { toDisplayText } = require("../../helpers/storedText.helper");
const q = require("./logs.queries");
const { screenText } = require("./logs.diagnostics");

/* The start of what an API call stored: enough to hold the address and the fields sent, which is
   where the number came from. Read for API entries only, and never shown to anybody. */
const HEAD_CHARS = 1000;
const HEAD_COLUMN = `IF(job_id > 0 AND log_type LIKE 'api%', LEFT(save_new_data, ${HEAD_CHARS}), NULL) AS request_head`;

/* The request fields the app's logger reads a record number from (sniff-node
   activityLog.middleware RESOURCE_ID_KEYS), and the kind of record each one names. A field that
   names no kind ("id", "job_id") is settled by the part of the API it was sent to. */
const KEY_KIND = Object.freeze({
  space_id: "space", spaceid: "space", space: "space",
  dog_id: "dog", dogid: "dog",
  booking_id: "booking", bookingid: "booking", booking: "booking",
});
const ID_KEYS = ["job_id", "id", "booking_id", "space_id", "dog_id", "gift_id", "credit_request_id", "discount_id", "spaceid", "bookingid", "dogid", "space", "booking"];
const AREA_KIND = Object.freeze({ dogs: "dog", spaces: "space" });

/* Entries written by one controller, which files the record's own row id (sniff-node
   dog.controller and space.controller). */
const TYPE_KIND = Object.freeze({
  add_dog: "dog", update_dog: "dog", delete_dog: "dog",
  create_space: "space", delete_space: "space", update_space_status: "space", accept_space_discount: "space",
});

const KIND_LABEL = Object.freeze({ space: "Space", dog: "Dog", booking: "Booking", record: "Record", none: "" });
const PAGE = Object.freeze({ space: "/spaces/", dog: "/dogs/", booking: "/bookings/" });
const NONE = Object.freeze({ kind: "none", kind_label: "", label: "General", detail: "", number: null, href: null,
  hint: "This entry is not about one space, dog or booking." });

/** The row id inside the app's "300" + row id form of a space reference, or 0. */
const rowIdOf300 = (number) => Number(/^300([1-9]\d*)$/.exec(String(number))?.[1] || 0);
/** The row id inside a booking code ("500" + row id), or 0. */
const rowIdOf500 = (number) => Number(/^500([1-9]\d*)$/.exec(String(number))?.[1] || 0);
const sameName = (a, b) => String(a || "").trim().toLowerCase() === String(b || "").trim().toLowerCase();
const shown = (text) => screenText(toDisplayText(text, { singleLine: true })).slice(0, 120);

/**
 * Reads, from the entry alone, what kind of record its number names and how sure that is.
 *
 * @param {object} row - Stored log fields: log_type, job_id, space_name and, for an API call, request_head.
 * @returns {{kind: string, number: number|null, stored: string, by: string}} The kind, the number,
 *   the space name the entry stored, and how the number is to be matched ("row" = the record's own
 *   row id, "name" = by the stored space name, "" = not at all).
 */
function refOf(row) {
  const number = Number(row.job_id) > 0 ? Number(row.job_id) : null;
  const stored = String(row.space_name || "").trim();
  const type = String(row.log_type || "").trim();
  if (!number) return { kind: stored ? "space" : "none", number: null, stored, by: "" };
  if (/^api/i.test(type)) {
    const head = String(row.request_head || "");
    let kind = null;
    for (const found of head.matchAll(new RegExp(`"(${ID_KEYS.join("|")})":\\s*"?${number}"?\\s*[,}]`, "g"))) {
      kind = KEY_KIND[found[1]] || kind;
      if (KEY_KIND[found[1]]) break;
    }
    /* No field of the request carried the number, or only a field that names no kind: the answer
       supplied it, and an answer from the dogs or the spaces API carries that record's own id. */
    kind ??= AREA_KIND[/"path":"\/api\/([a-z-]+)/i.exec(head)?.[1]] || null;
    return kind ? { kind, number, stored, by: "row" } : { kind: stored ? "space" : "record", number, stored, by: stored ? "name" : "" };
  }
  if (TYPE_KIND[type]) return { kind: TYPE_KIND[type], number, stored, by: "row" };
  /* Any other writer: the entry is about the space it names, and the number may be that space's
     row id, its published number or the app's "300" form - or not a space's number at all (an
     injury report files its own number beside the space's name). The name decides. */
  return stored ? { kind: "space", number, stored, by: "name" } : { kind: "record", number, stored, by: "" };
}

/* Spaces found by their published number. dtm_spaces has no index on it, so one answer is kept
   for a minute instead of reading the table again for every page that shows the same number. */
const NUMBER_TTL_MS = 60000;
const NUMBER_CACHE_MAX = 2000;
const byNumberCache = new Map();

/**
 * Reads the records a page of entries points at: at most one bounded statement per kind.
 *
 * @param {object[]} refs - What each entry names (refOf).
 * @param {Function} read - Runs one bounded statement (sql, values) and returns its rows.
 * @returns {Promise<object>} The spaces, dogs and bookings found, and the kinds that could not be read.
 */
async function lookUp(refs, read) {
  const want = { space: new Set(), number: new Set(), dog: new Set(), booking: new Set() };
  for (const ref of refs) {
    if (!ref.number) continue;
    if (ref.kind === "space") {
      want.space.add(ref.number);
      if (ref.by === "name") { want.number.add(ref.number); if (rowIdOf300(ref.number)) want.space.add(rowIdOf300(ref.number)); }
    } else if (ref.kind === "dog") want.dog.add(ref.number);
    else if (ref.kind === "booking") { want.booking.add(ref.number); if (rowIdOf500(ref.number)) want.booking.add(rowIdOf500(ref.number)); }
  }
  const unread = new Set();
  /* A name is an extra: when its read fails or runs out of time the entry is still listed, by its number. */
  const attempt = async (kind, ids, sql) => {
    if (!ids.length) return [];
    try { return await read(q.select(sql), { ids, limit: ids.length }); }
    catch (error) { if (error.type === "cancelled") throw error; unread.add(kind); return []; }
  };
  const ints = (set) => [...set].filter((n) => Number.isSafeInteger(n) && n > 0 && n <= 2147483647);
  const [spaces, dogs, bookings] = await Promise.all([
    attempt("space", ints(want.space), "id, space_id, name FROM dtm_spaces FORCE INDEX (PRIMARY) WHERE id IN (:ids) LIMIT :limit"),
    attempt("dog", ints(want.dog), "id, name FROM dtm_dogs FORCE INDEX (PRIMARY) WHERE id IN (:ids) LIMIT :limit"),
    attempt("booking", ints(want.booking), "id, booking_id FROM dtm_booking FORCE INDEX (PRIMARY) WHERE id IN (:ids) LIMIT :limit"),
  ]);
  const found = {
    space: new Map(spaces.map((s) => [Number(s.id), s])),
    dog: new Map(dogs.map((d) => [Number(d.id), d])),
    booking: new Map(bookings.map((b) => [Number(b.id), b])),
    number: new Map(),
    unread,
  };
  /* The published number is only needed for an entry whose stored name no space found by row id carries. */
  const now = Date.now();
  const numbers = ints(want.number).filter((number) => {
    const direct = [found.space.get(number), found.space.get(rowIdOf300(number))].filter(Boolean);
    const settled = refs.filter((r) => r.number === number && r.by === "name").every((ref) => direct.some((s) => sameName(s.name, ref.stored)));
    if (settled) return false;
    const kept = byNumberCache.get(number);
    if (kept && kept.until > now) { found.number.set(number, kept.rows); return false; }
    return true;
  });
  if (numbers.length) {
    try {
      const rows = await read(q.select("id, space_id, name FROM dtm_spaces WHERE space_id IN (:ids) LIMIT :limit"), { ids: numbers, limit: 64 });
      for (const number of numbers) {
        const matching = rows.filter((s) => Number(s.space_id) === number);
        found.number.set(number, matching);
        if (byNumberCache.size >= NUMBER_CACHE_MAX) byNumberCache.clear();
        byNumberCache.set(number, { until: now + NUMBER_TTL_MS, rows: matching });
      }
    } catch (error) { if (error.type === "cancelled") throw error; unread.add("space"); }
  }
  return found;
}

/**
 * Words one entry's subject for the list and the entry page.
 *
 * @param {object} ref - What the entry names (refOf).
 * @param {object} found - The records read for the page (lookUp).
 * @returns {{kind: string, kind_label: string, label: string, detail: string, number: number|null, href: string|null, hint: string}}
 *   The subject: its kind, the words to show, the space it also names, the page to open (null when no one
 *   record is proven) and a plain explanation.
 */
function wordOf(ref, found) {
  if (ref.kind === "none") return NONE;
  /* An entry about a dog or a booking can still name the space it happened at: that is kept as a second line. */
  const base = { kind: ref.kind, kind_label: KIND_LABEL[ref.kind], number: ref.number, href: null,
    detail: ref.kind !== "space" && ref.stored ? shown(ref.stored) : "" };
  const unread = found.unread.has(ref.kind) ? " Its name could not be read just now." : "";
  if (ref.kind === "record") {
    return { ...base, label: `Record #${ref.number}`,
      hint: `The entry names record ${ref.number} without saying what kind of record it is. Open the entry to see what was sent.` };
  }
  if (ref.kind === "dog") {
    const dog = found.dog.get(ref.number);
    if (!dog) return { ...base, label: `Dog #${ref.number}`, hint: unread ? unread.trim() : "This dog is no longer on file." };
    return { ...base, label: shown(dog.name) || "Unnamed dog", href: PAGE.dog + dog.id, hint: `Dog #${dog.id}` };
  }
  if (ref.kind === "booking") {
    const byRow = found.booking.get(ref.number);
    const coded = found.booking.get(rowIdOf500(ref.number));
    const byCode = coded && String(coded.booking_id || "").trim() === String(ref.number) ? coded : null;
    const matches = [byCode, byRow].filter(Boolean).filter((b, i, all) => all.findIndex((o) => Number(o.id) === Number(b.id)) === i);
    if (matches.length !== 1) {
      return { ...base, label: `Booking #${ref.number}`, hint: matches.length
        ? "This number is the code of one booking and the record number of another, so it is not linked to either."
        : unread ? unread.trim() : "This booking is no longer on file." };
    }
    const code = String(matches[0].booking_id || "").trim() || String(matches[0].id);
    return { ...base, label: `Booking #${code}`, href: PAGE.booking + matches[0].id, hint: `Booking record ${matches[0].id}` };
  }
  /* A space. */
  const stored = shown(ref.stored);
  if (ref.by === "row") {
    const space = found.space.get(ref.number);
    if (!space) return { ...base, label: stored || `Space #${ref.number}`, hint: unread ? unread.trim() : `Space #${ref.number} is no longer on file.` };
    return { ...base, label: stored || shown(space.name) || `Space #${space.id}`, href: PAGE.space + space.id, hint: `Space #${space.id}` };
  }
  if (!ref.number) return { ...base, label: stored, hint: "The entry names the space but not its number, so it is not linked." };
  const candidates = [found.space.get(ref.number), found.space.get(rowIdOf300(ref.number)), ...(found.number.get(ref.number) || [])]
    .filter(Boolean).filter((s, i, all) => all.findIndex((o) => Number(o.id) === Number(s.id)) === i);
  const named = candidates.filter((s) => sameName(s.name, ref.stored));
  if (named.length === 1) return { ...base, label: stored, href: PAGE.space + named[0].id, hint: `Space #${named[0].id}` };
  return { ...base, label: stored, hint: `Named as the entry recorded it (number ${ref.number}). It could not be matched to one space on file, so it is not linked.${unread}` };
}

/**
 * What each entry of a page is about.
 *
 * @param {object[]} rows - Stored log rows carrying log_type, job_id, space_name and request_head.
 * @param {Function} read - Runs one bounded statement (sql, values) and returns its rows.
 * @returns {Promise<Map<number, object>>} The subject of each entry, by the entry's id.
 */
async function describe(rows, read) {
  const refs = rows.map(refOf);
  const found = await lookUp(refs, read);
  return new Map(rows.map((row, i) => [Number(row.id), wordOf(refs[i], found)]));
}

/** Forgets the spaces kept by number, so one test cannot answer for another. */
const reset = () => byNumberCache.clear();

module.exports = { describe, refOf, wordOf, lookUp, reset, HEAD_COLUMN, NONE };
