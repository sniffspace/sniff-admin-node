// Reviews list and record: who wrote it, about whom or what, on which booking
// and space, and the stored text cleaned for reading. People are shown by first
// name; once this session has entered its access code the real surname is added
// from the sign-in service - on a review's own page, and on the list too until the
// window ends (owner, 4 Dec 2026), read as a list's are (identity.forList): someone
// still being read shows by first name for that moment.
const { queries, KIND_OF_TYPE } = require("./reviews.queries");
const { identity } = require("../../services/identity.service");
const { cleanSearch, wordsWithPeople } = require("../../helpers/search.helper");
const { listIdentity, listIdentityNotice } = require("../../helpers/list-identity.helper");
const { toDisplayText } = require("../../helpers/storedText.helper");
const { spaceTime } = require("../../helpers/space-time.helper");
const { addDays } = require("../dashboard/dashboard.helper");

const ok = (message, type, data) => ({ status: "1", code: 200, type, message, data });
const fail = (code, type, message, data = null) => ({ status: "0", code, type, message, data });

const KIND_LABELS = Object.freeze({ space: "Guest about a space", guest: "Host about a guest", dog: "Host about a dog" });

const toFilters = async (q) => {
  const filters = {
    kinds: q.kind,
    status: q.status,
    rating_min: q.rating_min,
    rating_max: q.rating_max,
    created_from: q.created_from,
    created_to_exclusive: q.created_to ? addDays(q.created_to, 1) : undefined,
    space_id: q.space_id,
    host_id: q.host_id,
    guest_id: q.guest_id,
    booking: q.booking,
    anonymous: q.anonymous,
    has_text: q.has_text,
    search: cleanSearch(q.search),
  };
  let notice = null;
  /* Each word is asked on its own (owner, 18 Dec 2026: every word must be found, in any field). */
  const { words, unavailable } = await wordsWithPeople(filters.search, (text) => identity.search(text, { names: true }));
  filters.words = words;
  if (unavailable) notice = "Search by a person's email, mobile or surname is not available right now - showing matches by review text, space, booking and first name only.";
  return { filters, notice };
};

const person = (id, firstname, lookup) => {
  if (!id) return null;
  const real = lookup && lookup.ok ? lookup.byId.get(Number(id)) : null;
  return { id: Number(id), name: [firstname, real && real.lastname].filter(Boolean).join(" ") || `Customer ${id}` };
};

const shape = (r, lookup) => {
  const kind = KIND_OF_TYPE[Number(r.review_type)];
  const host = person(r.host_id, r.host_firstname, lookup);
  const guest = person(r.guest_id, r.guest_firstname, lookup);
  const reviewer = person(r.user_id, r.reviewer_firstname, lookup);
  const about =
    kind === "space"
      ? { kind, id: Number(r.space_dog_id), name: r.space_name || `Space ${r.space_dog_id} (no longer listed)` }
      : kind === "dog"
        ? { kind, id: Number(r.space_dog_id), name: r.dog_name || `Dog ${r.space_dog_id} (no longer listed)` }
        : { kind, id: guest ? guest.id : null, name: guest ? guest.name : "Unknown guest" };
  return {
    id: Number(r.id),
    kind,
    kind_label: KIND_LABELS[kind],
    rating: r.rattings === null ? null : Number(r.rattings),
    text: toDisplayText(r.review_text),
    /* The old site stored markup in some reviews; saving an edit stores plain text. */
    text_has_markup: /<[^>]*>|&[a-z#0-9]+;/i.test(String(r.review_text || "")),
    anonymous: String(r.display_anonymous) === "1",
    visible: String(r.status) === "1",
    created: r.created_dt || null, // Sydney wall clock
    created_space_time: r.linked_space_id || r.storedBookingTimeZone
      ? spaceTime(r.created_dt, {
        space_id: r.linked_space_id, state: r.state, latitude: r.latitude, longitude: r.longitude,
        hostUserTimeZone: r.hostUserTimeZone, storedBookingTimeZone: r.storedBookingTimeZone,
      }, "sydney") : null,
    reviewer: reviewer ? { ...reviewer, role: kind === "space" ? "Guest" : "Host" } : null,
    about,
    host,
    guest,
    space: r.space_id ? { id: Number(r.space_id), name: r.space_name || `Space ${r.space_id} (no longer listed)` } : null,
    booking: r.booking_id ? { id: Number(r.booking_id), code: r.booking_code || null, date: r.booking_date ? String(r.booking_date).slice(0, 10) : null } : null,
  };
};

const peopleOf = (rows) => [...new Set(rows.flatMap((r) => [r.user_id, r.guest_id, r.host_id]).filter(Boolean).map(Number))];

const summarise = (rows) => {
  const out = { all: 0, shown: 0, hidden: 0, kinds: { space: 0, guest: 0, dog: 0 }, rating: null };
  let sum = 0;
  for (const g of rows) {
    const n = Number(g.n);
    out.all += n;
    out.kinds[KIND_OF_TYPE[Number(g.type)]] += n;
    if (String(g.status) === "1") {
      out.shown += n;
      sum += Number(g.total || 0);
    } else out.hidden += n;
  }
  out.rating = out.shown ? Number((sum / out.shown).toFixed(1)) : null;
  return out;
};

/**
 * One page of reviews: people by first name, with their real surname after the access code.
 *
 * @param {object} q - The validated query.
 * @param {object} paging - parseListQuery's paging.
 * @param {boolean} [revealed=false] - The session has entered its access code.
 * @returns {Promise<object>} The rows, paging, summary, identity_revealed / identity_pending and any notice.
 */
const list = async (q, paging, revealed = false) => {
  const { filters, notice } = await toFilters(q);
  const [rows, groups] = await Promise.all([queries.list(filters, paging), queries.summary(filters)]);
  const lookup = revealed ? await identity.forList(peopleOf(rows)) : null;
  const total = groups.reduce((sum, group) => {
    const kindMatches = !filters.kinds?.length || filters.kinds.includes(KIND_OF_TYPE[Number(group.type)]);
    const statusMatches = !filters.status || String(group.status) === (filters.status === "shown" ? "1" : "0");
    return kindMatches && statusMatches ? sum + Number(group.n) : sum;
  }, 0);
  return {
    rows: rows.map((r) => shape(r, lookup)),
    total,
    page: paging.page,
    perPage: paging.perPage,
    summary: summarise(groups),
    ...listIdentity(revealed, lookup),
    notice: [notice, rows.length ? listIdentityNotice(revealed, lookup) : null].filter(Boolean).join(" ") || null,
  };
};

const surnameNotice = (lookup) =>
  !lookup || lookup.ok
    ? null
    : lookup.reason === "locked" || lookup.reason === "access_ended"
      ? "Enter your access code again to see surnames."
      : "Surnames could not be loaded from the sign-in service right now.";

/** `revealed`: this session has entered its access code. */
const getOne = async (id, revealed = false) => {
  const r = await queries.one(id);
  if (!r) return fail(404, "not_found", "That review does not exist.");
  const lookup = revealed ? await identity.lookup(peopleOf([r]), { exact: true }) : null;
  const review = shape(r, lookup);
  /* The figure this review counts towards, as stored and as the rows give it. */
  let target = null;
  if (review.kind !== "guest") {
    const stored = await queries.targetFigures(review.kind, r.space_dog_id);
    target = stored ? { avg_rating: stored.total_review > 0 ? Number(stored.avg_rating) : null, total_review: Number(stored.total_review || 0) } : null;
  }
  return ok("Review", "review", { review, target, notice: surnameNotice(lookup) });
};

module.exports = { list, getOne, shape, toFilters, KIND_LABELS };
