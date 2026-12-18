// Bookings: list, record and CSV export (read-only part). Words and money
// follow the app (sniff-node booking / payment / completion code), so a booking
// reads the same here as in the app. The guest's and host's real surname, email
// and mobile come from the identity store - never the masked copies kept on the
// booking row.
const { cleanSearch, searchWords } = require("../../helpers/search.helper");
const { queries, STATUS_CODES } = require("./bookings.queries");
const { identity } = require("../../services/identity.service");
const log = require("../../helpers/log.helper");
const { positiveInt } = require("../../config/env");
const { wallClock, dayStartUtc, siteDayOf } = require("../../helpers/clock.helper");
const { spaceTime } = require("../../helpers/space-time.helper");
const { ledgerInstant } = require("../../helpers/ledger-clock.helper");
const { messageInstant } = require("../chat/chat.helper");
const { toDisplayText } = require("../../helpers/storedText.helper");
const { isRealDate, isoOrNull, dayOrNull } = require("../../helpers/db-date.helper");
const { addDays } = require("../dashboard/dashboard.helper");
const { KIND_LABELS } = require("../reviews/reviews.helper");
const { loadGiftCards, discountOf, giftBuyerText, maskCoupon, NO_GIFT_CARDS } = require("./bookings.giftcards");
const { showsReal, isPending, listIdentity, listIdentityNotice } = require("../../helpers/list-identity.helper");
const { firstNamesOf, nameFor } = require("../../helpers/stored-names.helper");

const ok = (message, type, data) => ({ status: "1", code: 200, type, message, data });
const fail = (code, type, message, data = null) => ({ status: "0", code, type, message, data });

const STATUS_OF_CODE = Object.freeze(Object.fromEntries(Object.entries(STATUS_CODES).map(([k, v]) => [v, k])));
const STATUS_LABELS = Object.freeze({ upcoming: "Upcoming", completed: "Completed", cancelled: "Cancelled", other: "Unknown status" });
const PAYMENT_OF_CODE = Object.freeze({ 1: "card", 0: "paypal", 2: "wallet", 3: "free" });
/**
 * Returns a copy of ledger rows ordered newest first.
 *
 * @param {Array<{id: number|string}>} rows - Ledger rows as the database returned them.
 * @returns {Array<object>} The same rows, highest id first; the input is left untouched.
 */
const newestFirst = (rows) => [...(rows || [])].sort((a, b) => Number(b.id) - Number(a.id));

const PAYMENT_LABELS = Object.freeze({ card: "Card", paypal: "PayPal", wallet: "Wallet", free: "No payment", unknown: "Not recorded" });
const CANCELLED_BY_LABELS = Object.freeze({ guest: "The guest", host: "The host", admin: "An admin", unknown: "Not recorded" });
const { photoOf } = require("../dogs/dogs.helper");
const OFFSET_NAMES = new Map([[480, "AWST"], [570, "ACST"], [600, "AEST"], [630, "ACDT"], [660, "AEDT"]]);

/**
 * Formats the stored visit offset without shifting the booking's local clock.
 *
 * @param {string|number|null} raw - The recorded timezone or offset in minutes.
 * @returns {string} The zone name or an explicit UTC offset.
 */
function bookingZone(raw) {
  const zone = String(raw ?? "").trim();
  if (!/^[+-]?\d+$/.test(zone)) return zone;
  const minutes = Number(zone);
  if (OFFSET_NAMES.has(minutes)) return OFFSET_NAMES.get(minutes);
  if (Math.abs(minutes) > 840) return "Unknown timezone";
  const abs = Math.abs(minutes);
  return minutes ? `UTC${minutes < 0 ? "?" : "+"}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}` : "UTC";
}

const LOG_WORDS = Object.freeze({ 0: "Started", 1: "Booked", 2: "Payment cancelled", 3: "Cancelled", 4: "Completed" });
/* sniff-react lib/dog-size.ts bands (the same words as the spaces module). */
const DOG_SIZES = Object.freeze({ 1: "Small (2-7kg)", 2: "Medium (8-11kg)", 3: "Intermediate (12-27kg)", 4: "Large (28-36kg)", 5: "X-Large (37+kg)" });

const cents = (v) => (v === null || v === undefined || v === "" ? 0 : Math.round(Number(v) * 100));
const statusOf = (code) => STATUS_OF_CODE[String(code)] || "other";
const paymentOf = (code) => PAYMENT_OF_CODE[String(code ?? "")] || "unknown";
/* A zero / unreadable date (the old site left some) is no date: null, never a crash (BUG-2806). */
const dayKey = dayOrNull;
/* A Sydney wall-clock value as the ISO string every admin screen shows as stored; a UTC column is moved to Sydney first. */
const asWall = (text) => (text ? `${String(text).slice(0, 19).replace(" ", "T")}.000Z` : null);
const fromUtc = (v) => {
  if (!isRealDate(v)) return null;
  const d = v instanceof Date ? v : new Date(`${String(v).replace(" ", "T")}Z`);
  return Number.isNaN(d.getTime()) ? null : asWall(wallClock(d));
};
const fromSydney = (v) => (!isRealDate(v) ? null : v instanceof Date ? isoOrNull(v) : asWall(v));
const isGift = (b) => ["gift", "giftcard"].includes(String(b.discount_type || "").trim().toLowerCase());

/**
 * What the host earns from a booking - sniff-node bookingCompletion.service
 * calculateHostTransaction, in cents: total - guest fee - (commission + dog fee);
 * a coupon the host is liable for (liability '2') comes off the host's share,
 * but never the guest fee part of it (BUG-2659).
 */
const hostEarnsCents = (b) => {
  const total = cents(b.total_price);
  const fee = cents(b.service_fee);
  const commission = cents(b.sniffspace_fee);
  const dogFee = cents(b.dog_fee);
  const discount = cents(b.discountamout);
  const type = String(b.discount_type || "").trim().toLowerCase();
  if (Number(b.discount_id || 0) && ["coupon", "coupen", "book_again"].includes(type) && String(b.discount_liability || "").trim() === "2") {
    const hostDiscount = Math.min(discount, Math.max(total - fee - dogFee, 0));
    return total - (fee + hostDiscount) - (commission + dogFee);
  }
  return total - fee - (commission + dogFee);
};

/*
 * CHANGE-2820 - a booking's guest and host: masked until the admin enters the
 * access code (the booking row's own stored masked name / email, the same ones
 * the old admin printed), then the real surname and email from the sign-in
 * store. `revealed` is false while hidden; `maskedEmail` is the row's copy.
 * `pending`: on a list after the code, this person is still being read - the
 * masked copies show for a moment, marked "pending" (owner, 4 Dec 2026).
 */
const person = (id, firstname, fallbackName, lookup, { maskedEmail = null, revealed = false, pending = false } = {}) => {
  if (!id) return null;
  const first = String(firstname || "").trim();
  if (!revealed) {
    return {
      id: Number(id),
      name: String(fallbackName || "").trim() || first || `Customer ${id}`,
      email: maskedEmail ? String(maskedEmail) : null,
      identity: pending ? "pending" : "masked",
    };
  }
  const real = lookup && lookup.ok ? lookup.byId.get(Number(id)) : null;
  return {
    id: Number(id),
    name: [first || String(fallbackName || "").trim(), real && real.lastname].filter(Boolean).join(" ") || `Customer ${id}`,
    email: real ? real.email || null : null,
    identity: !lookup || !lookup.ok ? "unavailable" : real ? "ok" : "missing",
  };
};

/**
 * One booking as a list row (the list, the calendar's day panel and the export).
 *
 * @param {object} b - The booking row with its masked copies.
 * @param {object|null} lookup - identity.forList's answer for the page; null while masked.
 * @param {boolean} [revealed=false] - The session has entered its access code (always false for an export).
 * @param {{cards: Map, history: Map}} [giftCards=NO_GIFT_CARDS] - loadGiftCards for the page.
 * @returns {object} The row the screen shows: each person in full once read, masked until then.
 */
const shapeRow = (b, lookup, revealed = false, giftCards = NO_GIFT_CARDS) => {
  const status = statusOf(b.booking_status);
  const payment = paymentOf(b.payment_method);
  const total = cents(b.total_price);
  const discount = cents(b.discountamout);
  return {
    id: Number(b.id),
    code: b.booking_id || "",
    space: { id: b.space_id ? Number(b.space_id) : null, name: b.space_name || "" },
    guest: person(b.user_id, b.guest_firstname, b.user_name, lookup, { maskedEmail: b.guest_masked_email, revealed: showsReal(revealed, lookup, b.user_id), pending: isPending(revealed, lookup, b.user_id) }),
    host: person(b.space_owner_id, b.host_firstname, b.space_owner_name, lookup, { maskedEmail: b.host_masked_email, revealed: showsReal(revealed, lookup, b.space_owner_id), pending: isPending(revealed, lookup, b.space_owner_id) }),
    date: dayKey(b.booking_date),
    from: b.checkin_time || "",
    to: b.checkout_time || "",
    zone: bookingZone(b.booking_time_zone),
    status,
    status_label: STATUS_LABELS[status],
    cancelled_by: status === "cancelled" ? (["guest", "host", "admin"].includes(b.cancel_by) ? b.cancel_by : "unknown") : null,
    total_cents: total,
    discount_cents: discount,
    paid_cents: Math.max(total - discount, 0),
    /* The gift card or coupon behind discount_cents (owner, 3 Dec 2026): both codes masked until the access code,
       in full after it - they are on the booking row, so no sign-in service read is needed (owner, 4 Dec 2026). */
    discount: discountOf(b, giftCards, revealed),
    wallet_cents: cents(b.paid_from_wallet),
    payment,
    payment_label: PAYMENT_LABELS[payment],
    dogs: Number(b.dogs || 0),
    booked: fromUtc(b.booking_created_dt),
    booked_space_time: spaceTime(b.booking_created_dt, b),
    invited_friends: String(b.isinvitation) === "1",
    joined: Number(b.ref_id) > 0 ? { id: Number(b.ref_id), code: b.ref_booking_id ? String(b.ref_booking_id) : null } : null,
    guest_reviewed: Number(b.guest_reviewed) === 1,
    host_reviewed: Number(b.host_reviewed) === 1,
  };
};

const toFilters = async (q, revealed = true) => {
  const filters = {
    status: q.status,
    state: q.state,
    date_from: q.date_from,
    date_to_exclusive: q.date_to ? addDays(q.date_to, 1) : undefined,
    /* booking_created_dt is UTC: a Sydney day range becomes its UTC instants. */
    booked_from: q.booked_from ? dayStartUtc(q.booked_from) : undefined,
    booked_to_exclusive: q.booked_to ? dayStartUtc(addDays(q.booked_to, 1)) : undefined,
    space_id: q.space_id,
    guest_id: q.guest_id,
    host_id: q.host_id,
    cancelled_by: q.cancelled_by,
    payment: q.payment,
    total_min: q.total_min,
    total_max: q.total_max,
    discount: q.discount,
    wallet: q.wallet,
    link: q.link,
    review: q.review,
    /* The list prints a booking as "#50050": typed or pasted that way it is still the booking (owner, 4 Dec 2026). */
    search: cleanSearch(q.search),
  };
  let notice = null;
  /* CHANGE-2831 (owner 2026-10-26: "bina uske bhi proper chalna chahiye") - searching by a real email, mobile or
     surname works WITHOUT the access code; only what is SHOWN stays masked until the code (CHANGE-2820). Each word
     is asked on its own (owner, 18 Dec 2026: every word must be found, in any field), so "Donna Evans" finds the
     booking whose guest is Donna and whose surname is Evans. A short number is only a booking; a long one may
     also be a mobile. */
  filters.words = await Promise.all(searchWords(filters.search).map(async (text) => {
    const number = /^\d{1,10}$/.test(text);
    if (number ? text.length < 6 : text.length < 2) return { text };
    const found = await identity.search(text, { names: true });
    if (found.ok) return { text, people: found.ids };
    if (!number) notice = "Search by email, mobile or surname is not available right now - showing matches by booking number, space and first name only.";
    return { text };
  }));
  return { filters, notice };
};

const peopleOf = (rows) => rows.flatMap((r) => [r.user_id, r.space_owner_id]).filter(Boolean);

/**
 * Labels the booking status filters from the exact counts for the displayed list.
 *
 * @param {object} counts - All status counts within the current date and state filters.
 * @returns {object[]} Display labels and counts in calendar order.
 */
function bookingStatusTabs({ upcoming, completed, cancelled, other = 0 }) {
  return [
    { key: '', label: 'All bookings', count: upcoming + completed + cancelled + other },
    { key: 'upcoming', label: 'Upcoming bookings', count: upcoming },
    { key: 'completed', label: 'Completed bookings', count: completed },
    { key: 'cancelled', label: 'Cancelled bookings', count: cancelled },
  ];
}

const list = async (q, paging, revealed = false) => {
  const { filters, notice } = await toFilters(q, revealed);
  const { rows, total, byStatus } = await queries.list(filters, paging);
  /* Hidden: the sign-in store is not asked; the booking row's own masked copies are shown. After the code the
     page's people are read for the list (identity.forList: kept per session, never a long wait). */
  const lookup = revealed ? await identity.forList(peopleOf(rows)) : null;
  const giftCards = await loadGiftCards(rows);
  const counts = { upcoming: 0, completed: 0, cancelled: 0, other: 0 };
  for (const r of byStatus) counts[statusOf(r.status)] += Number(r.n);
  return {
    rows: rows.map((r) => shapeRow(r, lookup, revealed, giftCards)),
    total,
    page: paging.page,
    perPage: paging.perPage,
    counts,
    status_tabs: bookingStatusTabs(counts),
    all_count: Object.values(counts).reduce((sum, n) => sum + n, 0),
    ...listIdentity(revealed, lookup),
    notice: [notice, listIdentityNotice(revealed, lookup)].filter(Boolean).join(" ") || null,
  };
};

/* ---------------- one booking ---------------- */

const ledgerKey = (b) => {
  const code = String(b.booking_id || "").trim();
  if (/^[0-9]+$/.test(code)) return Number(code);
  /* sniff-node bookingLedgerKey: a code-less (or B) booking keys its money rows on prefix + row id. */
  return Number(`${process.env.BOOKING_PREFIX || "500"}${b.id}`);
};

/* sniff-node bookingKeyCandidates: the row id, a numeric code, and prefix + row id. */
const keyCandidates = (b) => {
  const code = String(b.booking_id || "").trim();
  return [...new Set([Number(b.id), /^[0-9]+$/.test(code) ? Number(code) : 0, Number(`${process.env.BOOKING_PREFIX || "500"}${b.id}`)].filter((n) => n > 0))];
};

/* The refund part of a cancelled booking's page; if it cannot be read the page still opens and says so. */
const refundSection = async (bookingId) => {
  try {
    return await require("./bookings.refunds").refundOf(bookingId);
  } catch (error) {
    console.error(`[bookings] refund of booking ${bookingId} could not be read:`, error && error.message);
    return { state: "unavailable", state_label: "Could not be loaded", amount_cents: 0 };
  }
};

const getOne = async (id, revealed = false, pagedHistory = false) => {
  const b = await queries.one(id);
  if (!b || Number(b.is_deleted)) return fail(404, "not_found", "That booking does not exist.");
  const key = ledgerKey(b);
  const keys = keyCandidates(b);
  const [dogs, logRows, reschedules, reviews, wallet, hostLedger, linked, invitations, chat, refund] = await Promise.all([
    queries.dogs(id, b.booking_id),
    pagedHistory ? [] : queries.log(id),
    pagedHistory ? [] : queries.reschedules(id),
    queries.reviews(keys),
    queries.wallet(key),
    queries.hostLedger(key, b.booking_id, b.space_owner_id, b.id),
    queries.linked(b),
    queries.invitations(id),
    queries.chat(keys, b.user_id ?? null, b.space_owner_id ?? null),
    String(b.booking_status) === "3" ? refundSection(Number(b.id)) : null,
  ]);
  const people = revealed ? [b.user_id, b.space_owner_id, b.cancel_userid, ...reviews.map((r) => r.user_id), ...linked.map((l) => l.user_id), ...wallet.map((w) => w.userid), ...hostLedger.map((h) => h.userid)] : [];
  const lookup = revealed ? await identity.lookup(people.filter(Boolean), { exact: true }) : null;
  const real = (pid) => (revealed && lookup && lookup.ok ? lookup.byId.get(Number(pid)) : null);
  /* The admins named on a refund (who cancelled, sent it, closed it) are kept as masked copies in the refund record.
     After the code they are named in full (owner, 4 Dec 2026), read as a list's are: outside this page's own read and
     its cap of ten people, and after it, so a token's first read still runs alone. */
  const refundAdmins = refund ? [refund.cancelled_by && refund.cancelled_by.id, refund.sent && refund.sent.by_id, refund.closed && refund.closed.by_id].map(Number).filter((n) => n > 0) : [];
  const adminLookup = revealed && lookup && lookup.ok && refundAdmins.length ? await identity.forList(refundAdmins) : null;
  const adminFirstNames = adminLookup && adminLookup.ok ? await firstNamesOf(refundAdmins) : new Map();
  const adminName = (id, stored) => nameFor({ id: Number(id) || null, stored, revealed, lookup: adminLookup, firstNames: adminFirstNames });

  const status = statusOf(b.booking_status);
  const payment = paymentOf(b.payment_method);
  const total = cents(b.total_price);
  const discount = cents(b.discountamout);
  const paid = Math.max(total - discount, 0);
  /* A gift card is money paid earlier (when the card was bought); a coupon is a real discount. */
  const received = isGift(b) ? total : paid;
  const hostEarns = hostEarnsCents(b);
  const guest = person(b.user_id, b.guest_firstname, b.user_name, lookup, { maskedEmail: b.guest_masked_email, revealed });
  const host = person(b.space_owner_id, b.host_firstname, b.space_owner_name, lookup, { maskedEmail: b.host_masked_email, revealed });
  const cancelledBy = status === "cancelled" ? (["guest", "host", "admin"].includes(b.cancel_by) ? b.cancel_by : "unknown") : null;
  const nameOf = (pid, first) => person(pid, first, "", lookup, { revealed });

  /* The card that paid, read for this booking alone; its code and buyer in full only after the access code. */
  const giftDiscount = discountOf(b, isGift(b) ? await loadGiftCards([b]) : NO_GIFT_CARDS, revealed);
  return ok("Booking", "booking", {
    booking: {
      id: Number(b.id),
      code: b.booking_id || "",
      status,
      status_label: STATUS_LABELS[status],
      date: dayKey(b.booking_date),
      from: b.checkin_time || "",
      to: b.checkout_time || "",
      zone: bookingZone(b.booking_time_zone),
      booked: fromUtc(b.booking_created_dt),
      booked_space_time: spaceTime(b.booking_created_dt, b),
      completed: fromUtc(b.completed_at),
      completed_space_time: spaceTime(b.completed_at, b),
      comment: toDisplayText(b.comment),
      adults: b.adult_attend === null ? null : Number(b.adult_attend),
      adult_names: b.adult_name || "",
      kids: Number(b.kid_attend) === 1 ? Number(b.no_of_kid || 0) : 0,
      invited_friends: String(b.isinvitation) === "1",
      joined: Number(b.ref_id) > 0 ? { id: Number(b.ref_id), code: b.ref_booking_id ? String(b.ref_booking_id) : null } : null,
    },
    space: { id: b.space_id ? Number(b.space_id) : null, name: b.space_name || "", address: b.space_address || "", listed: Boolean(b.space_exists) },
    guest: guest && { ...guest, mobile: real(b.user_id) ? real(b.user_id).mobile || null : null },
    host: host && { ...host, mobile: real(b.space_owner_id) ? real(b.space_owner_id).mobile || null : null },
    money: {
      price_summary: require("./bookings.pricesummary").priceSummary(b, dogs),
      booking_amount_cents: total - cents(b.service_fee),
      total_payable_cents: total - (Number(b.discount_id) ? discount : 0),
      /* Who pays for a coupon (discount_liability 1 = the platform, 2 = the host's earnings). Every booking carries a
         liability value, so it is named only when the booking has a coupon (owner asked what "Liable" meant, 18 Dec 2026). */
      liable: discount > 0 && !isGift(b) ? ({ 1: "SniffSpace", 2: "The host" }[String(b.discount_liability || "").trim()] || null) : null,
      discount_offer: Number(b.discount_id) && b.discount != null ? {
        value: Number(b.discount), percentage: Number(b.coupen_type) === 2,
        label: isGift(b) ? "Gift card" : Number(b.discount_rule_type) === 2 ? "Discount" : "Coupon",
      } : null,
      total_cents: total,
      guest_fee_cents: cents(b.service_fee),
      commission_cents: cents(b.sniffspace_fee),
      dog_fee_cents: cents(b.dog_fee),
      gst_cents: cents(b.gst),
      discount_cents: discount,
      /* The coupon code: masked until the access code, like the gift card's (owner, 4 Dec 2026). */
      discount_title: revealed ? String(b.discount_title || "").trim() : maskCoupon(b.discount_title),
      discount_kind: discount > 0 ? (isGift(b) ? "gift" : "coupon") : null,
      discount_host_pays: discount > 0 && !isGift(b) && String(b.discount_liability || "").trim() === "2",
      paid_cents: paid,
      wallet_cents: cents(b.paid_from_wallet),
      other_cents: cents(b.paid_from_other),
      payment,
      payment_label: PAYMENT_LABELS[payment],
      payment_reference: b.transcation_id || b.payment_intent || "",
      host_earns_cents: hostEarns,
      gift_card_cents: isGift(b) ? discount : 0,
      gift_card: giftDiscount && giftDiscount.kind === "gift" ? giftDiscount : null,
      sniffspace_keeps_cents: received - hostEarns,
    },
    cancellation: cancelledBy
      ? {
          by: cancelledBy,
          by_label: CANCELLED_BY_LABELS[cancelledBy],
          who: b.cancel_userid ? nameOf(b.cancel_userid, b.canceller_firstname) : null,
          reason: toDisplayText(b.cancel_reason),
        }
      : null,
    dogs: dogs.map((d) => ({
      id: Number(d.id),
      dog_id: d.dog_id ? Number(d.dog_id) : null,
      name: d.dog_name || "",
      gender: d.dog_gender || "",
      size: DOG_SIZES[Number(d.dog_size)] || "",
      weight: d.dog_weight || "",
      desexed: d.dog_desexed || "",
      cost_cents: d.dog_cost === null ? null : cents(d.dog_cost),
      photo: photoOf(d.dog_image_url) || photoOf(d.current_image),
      vaccination_on_file: Boolean(String(d.vaccdetailsurl || "").trim()),
    })),
    ...(pagedHistory ? { history_mode: "paged" } : {}),
    timeline: logRows.map((l) => ({ id: Number(l.id), status: statusOf(l.booking_status), label: LOG_WORDS[String(l.booking_status)] || "Changed", amount_cents: cents(l.total), at: fromSydney(l.log_date), space_time: spaceTime(l.log_date, b, "sydney") })),
    reschedules: reschedules.map((r) => ({ id: Number(r.id), date: dayKey(r.reschedule_date), from: r.from_time || "", to: r.to_time || "", at: fromSydney(r.created), space_time: spaceTime(r.created, b, "sydney") })),
    reviews: reviews.map((r) => {
      const kind = Number(r.review_type) === 1 ? "space" : Number(r.review_type) === 2 ? "guest" : "dog";
      return {
        id: Number(r.id),
        kind,
        kind_label: KIND_LABELS[kind],
        rating: r.rattings === null ? null : Number(r.rattings),
        text: toDisplayText(r.review_text),
        visible: String(r.status) === "1",
        anonymous: String(r.display_anonymous) === "1",
        created: fromSydney(r.created_dt),
        created_space_time: spaceTime(r.created_dt, b, "sydney"),
        author: nameOf(r.user_id, r.author_firstname),
        dog: kind === "dog" ? { id: Number(r.space_dog_id), name: r.dog_name || `Dog ${r.space_dog_id}` } : null,
      };
    }),
    /* Newest first (owner, 30 Nov 2026): an entry a cancellation or refund has just written is
       the first line the admin sees. The rows are still READ oldest first - the order anything
       that walks a ledger chronologically relies on - and only turned round here. */
    wallet: newestFirst(wallet).map((w) => ({
      id: Number(w.id),
      person: nameOf(w.userid, ""),
      type: w.type === "d" ? "debit" : "credit",
      description: w.description || "",
      amount_cents: cents(w.amount),
      balance_cents: cents(w.balance),
      /* The real moment, row by row: the old site's lines are stored 10-11 h early (ledger-clock.helper). Its day is
         the Sydney day of that moment, the day the time beside it shows (owner, 4 Dec 2026). */
      day: siteDayOf(ledgerInstant(w.created_date, w.booking_date)),
      created_space_time: spaceTime(ledgerInstant(w.created_date, w.booking_date), b),
    })),
    host_ledger: newestFirst(hostLedger).map((h) => ({
      id: Number(h.id),
      person: nameOf(h.userid, ""),
      type: h.type === "d" ? "debit" : "credit",
      description: h.description || "",
      amount_cents: cents(h.amount),
      balance_cents: h.balance == null ? null : cents(h.balance),
      paid_out: String(h.is_paid) === "1",
      /* paid_date holds the real moment the host was paid (the old admin's Sydney session): its Sydney day, as the invoice prints it (BUG-3326). */
      paid_day: siteDayOf(h.paid_date),
      day: siteDayOf(ledgerInstant(h.created_date, h.booking_date)),
      created_space_time: spaceTime(ledgerInstant(h.created_date, h.booking_date), b),
      paid_space_time: spaceTime(h.paid_date, b),
    })),
    linked: linked.map((l) => {
      const s = statusOf(l.booking_status);
      return {
        id: Number(l.id),
        code: l.booking_id || "",
        relation: Number(l.id) === Number(b.ref_id) ? "joined" : "friend",
        status: s,
        status_label: STATUS_LABELS[s],
        guest: person(l.user_id, l.guest_firstname, l.user_name, lookup, { revealed }),
        total_cents: cents(l.total_price),
      };
    }),
    invitations: invitations.map((i) => ({ id: Number(i.id), name: i.name || "", email: i.email || "", accepted: Number(i.invite_status) === 1 })),
    chat: { messages: Number(chat && chat.messages ? chat.messages : 0), last_at: chat && chat.last_at ? fromUtc(chat.last_at) : null, last_space_time: spaceTime(messageInstant(chat?.last_at, chat?.last_epoch), b) },
    /* A refund from an admin cancellation (to send / sent / none); null otherwise. Required here, not at the top: the refunds module uses this one. */
    refund: refund && { ...refund, cancelled_space_time: spaceTime(refund.cancelled_at, b, "sydney"),
      ...(refund.cancelled_by ? { cancelled_by: { ...refund.cancelled_by, name: adminName(refund.cancelled_by.id, refund.cancelled_by.name) } } : {}),
      ...(refund.sent ? { sent: { ...refund.sent, by: adminName(refund.sent.by_id, refund.sent.by), space_time: spaceTime(refund.sent.at, b) } } : {}),
      ...(refund.closed ? { closed: { ...refund.closed, by: adminName(refund.closed.by_id, refund.closed.by) } } : {}) },
    actions: { can_cancel: status !== "cancelled" },
    identity_revealed: revealed,
    /* Admins on the refund still being read: while above 0 the page asks again a moment later. */
    identity_pending: listIdentity(revealed, adminLookup).identity_pending,
    notice: revealed && lookup && !lookup.ok ? "Real names and contact details could not be loaded from the sign-in service right now." : null,
  });
};

/* ---------------- CSV export ---------------- */

const csvCell = (value) => {
  let text = value === null || value === undefined ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
};
const csvLine = (cells) => `${cells.map(csvCell).join(",")}\r\n`;
const dollars = (c) => (c === null || c === undefined ? "" : (c / 100).toFixed(2));
const wall = (iso) => (iso ? iso.slice(0, 19).replace("T", " ") : "");

const CSV_COLUMNS = [
  ["Booking ID", (r) => r.id],
  ["Booking number", (r) => r.code],
  ["Status", (r) => r.status_label],
  ["Visit date", (r) => r.date],
  ["From", (r) => r.from],
  ["To", (r) => r.to],
  ["Space ID", (r) => r.space.id],
  ["Space", (r) => r.space.name],
  ["Space address", (r) => r.address],
  ["Guest ID", (r) => r.guest && r.guest.id],
  ["Guest", (r) => r.guest && r.guest.name],
  ["Guest email", (r) => r.guest && r.guest.email],
  ["Host ID", (r) => r.host && r.host.id],
  ["Host", (r) => r.host && r.host.name],
  ["Host email", (r) => r.host && r.host.email],
  ["Dogs", (r) => r.dogs],
  ["Booking price ($)", (r) => dollars(r.total_cents)],
  ["Guest booking fee ($)", (r) => dollars(r.guest_fee_cents)],
  ["Sniffspace commission ($)", (r) => dollars(r.commission_cents)],
  ["Discount ($)", (r) => dollars(r.discount_cents)],
  ["Discount", (r) => r.discount_title],
  ["Guest paid ($)", (r) => dollars(r.paid_cents)],
  ["Paid from wallet ($)", (r) => dollars(r.wallet_cents)],
  ["Paid by", (r) => r.payment_label],
  ["Host earns ($)", (r) => dollars(r.host_earns_cents)],
  ["Booked (Sydney time)", (r) => wall(r.booked)],
  ["Cancelled by", (r) => (r.cancelled_by ? CANCELLED_BY_LABELS[r.cancelled_by] : "")],
  ["Cancel reason", (r) => r.cancel_reason],
  ["Guest reviewed", (r) => (r.guest_reviewed ? "Yes" : "No")],
  ["Host reviewed", (r) => (r.host_reviewed ? "Yes" : "No")],
  /* Added last (3 Dec 2026) so every earlier column keeps its place in a saved sheet. */
  ["Gift card", (r) => (r.discount && r.discount.kind === "gift" ? (r.discount.card.code || `Card #${r.discount.card.id || "?"} (not found)`) : "")],
  ["Gift card bought by", (r) => giftBuyerText(r.discount)],
  ["Gift card history ($)", (r) => (r.discount && r.discount.kind === "gift" ? dollars(r.discount.history ? r.discount.history.used_cents : 0) : "")],
  ["Gift card matches its history", (r) => (r.discount && r.discount.kind === "gift" ? (r.discount.matches ? "Yes" : "No") : "")],
];

const prepareExport = async (q, revealed = false) => {
  const { filters, notice } = await toFilters(q, revealed);
  /* An export cannot show the screen's notice, so a search that could not run stops it - never a silently partial
     file. Every export is masked since 26 Nov 2026, so this now applies to all of them. */
  if (notice) return fail(503, "search_unavailable", notice);
  const total = await queries.count(filters);
  const max = positiveInt(process.env.ADMIN_EXPORT_MAX_ROWS, 100000);
  if (total === 0) return fail(404, "empty", "No bookings match these filters, so there is nothing to export.");
  if (total > max) return fail(400, "too_many_rows", `${total.toLocaleString("en-AU")} bookings match. An export can hold up to ${max.toLocaleString("en-AU")} - narrow the filters and export in parts.`);
  return ok("Ready", "export_ready", { filters, total, ascending: q.sort === "id" && q.order === "asc", revealed });
};

const writeExport = async (res, prepared, actor, isClosed) => {
  const { filters, total, ascending, revealed = false } = prepared.data;
  const chunk = positiveInt(process.env.ADMIN_EXPORT_CHUNK, 1000);
  res.write("﻿");
  res.write(csvLine(CSV_COLUMNS.map(([h]) => h)));
  let afterId = null;
  let written = 0;
  let noIdentity = false;
  while (!isClosed()) {
    const rows = await queries.exportChunk(filters, { afterId, ascending, limit: chunk });
    if (!rows.length) break;
    const lookup = revealed ? await identity.lookup(peopleOf(rows)) : null;
    if (revealed && lookup && !lookup.ok) noIdentity = true;
    const giftCards = await loadGiftCards(rows);
    for (const b of rows) {
      const r = {
        ...shapeRow(b, lookup, revealed, giftCards),
        address: b.space_address || "",
        guest_fee_cents: cents(b.service_fee),
        commission_cents: cents(b.sniffspace_fee),
        discount_title: revealed ? String(b.discount_title || "").trim() : maskCoupon(b.discount_title),
        host_earns_cents: hostEarnsCents(b),
        cancel_reason: toDisplayText(b.cancel_reason),
      };
      res.write(csvLine(CSV_COLUMNS.map(([, get]) => get(r))));
    }
    written += rows.length;
    afterId = rows[rows.length - 1].id;
    if (rows.length < chunk) break;
  }
  if (noIdentity) res.write(csvLine(["Note: real surnames and emails could not be loaded from the sign-in service for some rows."]));
  res.end();
  await log.writeActivity({
    user: actor.user,
    logType: "Bookings exported",
    description: `Bookings exported to CSV: ${written} of ${total} rows`,
    newData: { filters: { ...filters, words: filters.words ? filters.words.map((w) => w.text) : undefined }, rows: written },
  });
  return written;
};

module.exports = { bookingStatusTabs, LOG_WORDS, fromUtc, list, getOne, prepareExport, writeExport, shapeRow, hostEarnsCents, ledgerKey, keyCandidates, statusOf, STATUS_LABELS, PAYMENT_LABELS, CANCELLED_BY_LABELS };
