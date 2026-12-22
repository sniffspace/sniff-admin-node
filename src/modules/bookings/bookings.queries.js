// Bookings: the SQL. Read-only. Every value bound; only whitelisted columns reach
// ORDER BY (myAdmin pasted the request's o_field straight into SQL).
//
// dtm_booking facts this file relies on (measured on the live copy 2026-10-24):
//   booking_status  '1' upcoming, '3' cancelled, '4' completed ('0' / '2' never written)
//   booking_date    the visit's own day (the space's calendar), time part 00:00
//   booking_created_dt  UTC (10.5 h behind the Sydney log rows, every year)
//   total_price = sub_total, both BEFORE the discount; the guest paid total_price - discountamout
//   payment_method  '1' card, '0' PayPal, '2' wallet, '3' nothing to charge
//   isinvitation '1' = the guest invited friends; ref_id > 0 = a friend's booking
//                joining booking ref_id (its code ends in B)
//   dtm_review / dtm_booking_dog / dtm_booking_log key on the booking ROW id.
const { SYNCED_SQL } = require("../finance/finance.provider-sync");
const { sequelize } = require("../../bootstrap/database");
const { scopeHostRows } = require("./bookings.host-rows");
const { STATES } = require("../dashboard/dashboard.helper");
const { positiveInt } = require("../../config/env");

const hint = () => `/*+ MAX_EXECUTION_TIME(${positiveInt(process.env.LIST_QUERY_TIMEOUT_MS, 8000)}) */`;
const select = async (sql, replacements = {}) => {
  const [rows] = await sequelize.query(sql.replace("SELECT", `SELECT ${hint()}`), { replacements });
  return rows;
};

/*
 * Soft-deleted bookings. Nothing in the app or the old site sets dtm_booking.is_deleted
 * (0 rows on live), yet a plain "b.is_deleted = 0" makes MySQL read every 3.9 KB row of
 * the table (140 MB) for each count, because no index holds is_deleted. So the few
 * deleted ids are read once every few minutes and left out by primary key, which keeps
 * the status / space / guest / host indexes usable. A booking's own page still checks
 * is_deleted on the row itself.
 */
let deleted = { ids: [], at: 0, pending: null };
const deletedIds = async () => {
  if (Date.now() - deleted.at < positiveInt(process.env.BOOKING_DELETED_CACHE_MS, 300000)) return deleted.ids;
  if (!deleted.pending) {
    deleted.pending = select("SELECT b.id FROM dtm_booking b WHERE b.is_deleted <> 0")
      .then((rows) => {
        deleted = { ids: rows.map((r) => Number(r.id)), at: Date.now(), pending: null };
        return deleted.ids;
      })
      .catch((error) => {
        deleted.pending = null;
        throw error;
      });
  }
  return deleted.pending;
};
const forgetDeleted = () => {
  deleted = { ids: [], at: 0, pending: null };
};

const STATUS_CODES = Object.freeze({ upcoming: "1", cancelled: "3", completed: "4" });
const PAYMENT_CODES = Object.freeze({ card: "1", paypal: "0", wallet: "2", free: "3" });
/* The admin actions that move or settle money on a booking, each written with its ledger rows (refund history). */
const REFUND_ACTIONS = Object.freeze(["REFUND_RECORDED", "CANCELLED", "CANCEL", "CREDIT_REVERSED", "HOST_CREDITED", "REFUND_SENT", "REFUND_CLOSED"]);
/* A booking's refund history shows at most this many actions; real bookings have a handful. */
const REFUND_HISTORY_MAX = 50;

/* Review kinds (reviews module): 1 guest -> space, 0 host -> dog, 2 host -> guest. */
const GUEST_REVIEW = "EXISTS (SELECT 1 FROM dtm_review r WHERE r.booking_id = b.id AND r.review_type = 1)";
const HOST_REVIEW = "EXISTS (SELECT 1 FROM dtm_review r WHERE r.booking_id = b.id AND r.review_type IN (0, 2))";

const SORTS = Object.freeze({
  id: "b.id",
  date: "b.booking_date",
  booked: "b.booking_created_dt",
  total_cents: "b.total_price",
  /* NULL and 0 both mean "no discount" (live copy, 4 Dec 2026: 46,843 NULL, 23 at 0): folded together they tie,
     so the id orders every booking without one - the bare column put the 0s above the NULLs when descending. */
  discount_cents: "COALESCE(b.discountamout, 0)",
  space: "b.space_name",
  status: "b.booking_status",
});
const NULLABLE_SORTS = Object.freeze(["b.booking_date", "b.booking_created_dt", "b.total_price", "b.space_name", "COALESCE(b.discountamout, 0)"]);
/* The Gift card / coupon column's own rule (discountOf in bookings.giftcards.js), so every Discount choice lists
   exactly the bookings that show it: a gift card whenever the discount type is a gift card - at any amount (live
   copy, 9 Oct 2026: 8 old-site bookings record $0.00 against a card) - a coupon when anything else took more than
   $0 off, and "—" otherwise. The column trims the stored word, so the SQL does too. */
const GIFT_TYPE = "LOWER(TRIM(COALESCE(b.discount_type, ''))) IN ('gift', 'giftcard')";
const NO_DISCOUNT = `(COALESCE(b.discountamout, 0) <= 0 AND NOT ${GIFT_TYPE})`;
/* "No value" for a sort: NULL, and for the two dates also the old site's zero date (live has 9
   visits dated 0000-00-00) - they go last whichever way it is sorted, like every other empty value. */
const EMPTY_WHEN = Object.freeze({
  "b.booking_date": "(b.booking_date IS NULL OR b.booking_date < '1000-01-01')",
  "b.booking_created_dt": "(b.booking_created_dt IS NULL OR b.booking_created_dt < '1000-01-01')",
  /* No gift card or coupon: the Gift card / coupon column shows "—" (NO_DISCOUNT, below). */
  "COALESCE(b.discountamout, 0)": NO_DISCOUNT,
});
/* The discount a list row names (its gift card or coupon) - read for the page's rows only. */
const DISCOUNT_COLUMNS = "b.discount_id, b.discount_type, b.discount_title, b.discount_rule_type";
/* A gift-card booking whose own amount is not what its card's history records for it (one dtm_gift_history row
   per use, its description = the booking's row id). Live copy, 9 Oct 2026: the 8 old-site bookings that record
   $0.00 against the card's real use. */
const GIFT_CHECK = `(${GIFT_TYPE} AND ROUND(COALESCE(b.discountamout, 0) * 100) <> COALESCE((
    SELECT ROUND(SUM(h.used_amount) * 100) FROM dtm_gift_history h
     WHERE h.gift_id = b.discount_id AND h.used_amount > 0 AND TRIM(h.description) = CAST(b.id AS CHAR)), 0))`;

const CLOCK_COLUMNS = `b.booking_time_zone, location.state, location.latitude, location.longitude, bookingHost.usertimezone AS hostUserTimeZone`;
const CLOCK_JOINS = `LEFT JOIN dtm_spaces location ON location.id = b.space_id
  LEFT JOIN dtm_user bookingHost ON bookingHost.id = b.space_owner_id`;
const LIST_COLUMNS = `b.id, b.booking_id, b.space_id, b.space_name, b.booking_date, b.checkin_time, b.checkout_time, ${CLOCK_COLUMNS},
  b.booking_status, b.user_id, b.user_name, b.space_owner_id, b.space_owner_name, b.total_price, b.service_fee, b.discountamout,
  b.paid_from_wallet, b.payment_method, b.booking_created_dt, b.cancel_by, b.isinvitation, b.ref_id, b.ref_booking_id,
  b.user_email AS guest_masked_email, b.space_owner_email AS host_masked_email,
  (SELECT u.firstname FROM dtm_user u WHERE u.id = b.user_id) AS guest_firstname,
  bookingHost.firstname AS host_firstname,
  (SELECT COUNT(*) FROM dtm_booking_dog bd WHERE bd.booking_id = b.id) AS dogs,
  ${GUEST_REVIEW} AS guest_reviewed, ${HOST_REVIEW} AS host_reviewed`;

const { anywhere, isNumber, searchWords } = require("../../helpers/search.helper");
/* The words to find: those the helper prepared (each with the people the identity index matched), else the search's own. */
const searchTerms = (f) => (Array.isArray(f.words) ? f.words : searchWords(f.search).map((text) => ({ text })));

/**
 * WHERE for the list from already-validated filters (`skipStatus` for the status tab counts).
 * @returns {{where: string, replacements: object}}
 */
const buildWhere = (f, { skipStatus = false } = {}) => {
  const where = [];
  const replacements = {};
  if (f.deleted_ids && f.deleted_ids.length) {
    where.push("b.id NOT IN (:deletedIds)");
    replacements.deletedIds = f.deleted_ids;
  }
  if (f.state) {
    where.push("b.space_id IN (SELECT s.id FROM dtm_spaces s WHERE LOWER(TRIM(s.state)) IN (:stateSpellings))");
    replacements.stateSpellings = STATES[f.state];
  }
  if (!skipStatus && f.status && f.status.length) {
    where.push("b.booking_status IN (:statuses)");
    replacements.statuses = f.status.map((s) => STATUS_CODES[s]);
  }
  for (const [key, column] of [
    ["date", "b.booking_date"],
    ["booked", "b.booking_created_dt"],
  ]) {
    if (f[`${key}_from`]) {
      where.push(`${column} >= :${key}From`);
      replacements[`${key}From`] = f[`${key}_from`];
    }
    if (f[`${key}_to_exclusive`]) {
      where.push(`${column} < :${key}To`);
      replacements[`${key}To`] = f[`${key}_to_exclusive`];
      /* A booking without a real date (zero date) never matches a date filter. */
      if (!f[`${key}_from`]) where.push(`${column} >= '1000-01-01'`);
    }
  }
  for (const [key, column] of [
    ["space_id", "b.space_id"],
    ["guest_id", "b.user_id"],
    ["host_id", "b.space_owner_id"],
  ]) {
    if (f[key]) {
      where.push(`${column} = :${key}`);
      replacements[key] = f[key];
    }
  }
  if (f.cancelled_by && f.cancelled_by.length) {
    const any = [];
    const named = f.cancelled_by.filter((c) => c !== "unknown");
    if (named.length) {
      any.push("(b.booking_status = '3' AND b.cancel_by IN (:cancelledBy))");
      replacements.cancelledBy = named;
    }
    if (f.cancelled_by.includes("unknown")) any.push("(b.booking_status = '3' AND (b.cancel_by IS NULL OR b.cancel_by = ''))");
    where.push(`(${any.join(" OR ")})`);
  }
  if (f.payment && f.payment.length) {
    where.push("b.payment_method IN (:payments)");
    replacements.payments = f.payment.map((p) => PAYMENT_CODES[p]);
  }
  if (f.total_min !== undefined) {
    where.push("b.total_price >= :totalMin");
    replacements.totalMin = f.total_min;
  }
  if (f.total_max !== undefined) {
    where.push("b.total_price <= :totalMax");
    replacements.totalMax = f.total_max;
  }
  if (f.discount === "any") where.push(`NOT ${NO_DISCOUNT}`);
  if (f.discount === "none") where.push(NO_DISCOUNT);
  if (f.discount === "gift") where.push(`(${GIFT_TYPE})`);
  if (f.discount === "coupon") where.push(`(b.discountamout > 0 AND NOT ${GIFT_TYPE})`);
  if (f.discount === "gift_check") where.push(GIFT_CHECK);
  if (f.wallet === "1") where.push("b.paid_from_wallet > 0");
  if (f.wallet === "0") where.push("(b.paid_from_wallet IS NULL OR b.paid_from_wallet = 0)");
  if (f.link === "invited_friends") where.push("b.isinvitation = '1'");
  if (f.link === "friend") where.push("b.ref_id > 0");
  if (f.link === "none") where.push("(b.isinvitation <> '1' AND (b.ref_id IS NULL OR b.ref_id = 0))");
  if (f.review === "guest_given") where.push(GUEST_REVIEW);
  if (f.review === "guest_missing") where.push(`(b.booking_status = '4' AND NOT ${GUEST_REVIEW})`);
  if (f.review === "host_given") where.push(HOST_REVIEW);
  if (f.review === "host_missing") where.push(`(b.booking_status = '4' AND NOT ${HOST_REVIEW})`);

  /* Search (owner, 18 Dec 2026: "96B" found nothing although booking 50096B exists): every word must be found,
     anywhere, in any order. A number is a booking (any part of its row id or code) - never a scan of names.
     Other words: a code ("96B"), the space's name, the first names kept on the booking, and the people the identity
     index matched for that word by email, surname or mobile. */
  const words = searchTerms(f);
  words.forEach((word, i) => {
    const any = [];
    /* The codes found up front on the narrow (space_id, booking_id) index (codeIds below); a word matching
       thousands of codes keeps the plain LIKE instead. */
    const codes = Array.isArray(f.word_codes) ? f.word_codes[i] : undefined;
    if (Array.isArray(codes)) {
      if (codes.length) {
        any.push(`b.id IN (:codeIds${i})`);
        replacements[`codeIds${i}`] = codes;
      }
    } else {
      any.push(`b.booking_id LIKE :code${i}`);
      replacements[`code${i}`] = anywhere(word.text);
    }
    if (isNumber(word.text)) {
      any.push(`b.id = :num${i}`);
      if (!Array.isArray(codes)) any.push(`CAST(b.id AS CHAR) LIKE :code${i}`);
      replacements[`num${i}`] = Number(word.text);
    } else {
      any.push(`b.space_name LIKE :like${i} COLLATE utf8mb4_unicode_ci`, `b.user_name LIKE :like${i} COLLATE utf8mb4_unicode_ci`, `b.space_owner_name LIKE :like${i} COLLATE utf8mb4_unicode_ci`);
      replacements[`like${i}`] = anywhere(word.text);
    }
    if (word.people && word.people.length) {
      any.push(`b.user_id IN (:people${i})`, `b.space_owner_id IN (:people${i})`);
      replacements[`people${i}`] = word.people;
    }
    where.push(any.length ? `(${any.join(" OR ")})` : "0 = 1");
  });
  return { where: where.length ? where.join(" AND ") : "1 = 1", replacements };
};

const CODE_IDS_MAX = 2000;
/**
 * The bookings whose code or row ID contains a word, read from the narrow (space_id, booking_id) index alone - one pass over
 * that index, not over the table's rows.
 *
 * @param {string} word - One search word.
 * @returns {Promise<number[]|undefined>} The booking ids, or undefined when more than 2,000 match.
 */
const codeIds = async (word) => {
  const rows = await select(
    `SELECT b.id FROM dtm_booking b FORCE INDEX (idx_booking_space_covering) WHERE b.booking_id LIKE :code${isNumber(word) ? " OR CAST(b.id AS CHAR) LIKE :code" : ""} LIMIT :cap`,
    { code: anywhere(word), cap: CODE_IDS_MAX + 1 },
  );
  return rows.length > CODE_IDS_MAX ? undefined : rows.map((r) => Number(r.id));
};
/* Everything a WHERE needs that is read up front: the deleted ids and each word's code matches. */
const prepare = async (filters) => {
  const words = searchTerms(filters);
  const [ids, codes] = await Promise.all([deletedIds(), Promise.all(words.map((word) => codeIds(word.text)))]);
  return { ...filters, words, deleted_ids: ids, word_codes: codes };
};

const queries = {
  /**
   * One page and the counts. The total is not a second COUNT: it is the sum of the
   * per-status counts (the status tabs) for the chosen statuses - one pass, not two.
   */
  async list(filters, { sort, order, limit, offset }) {
    const f = await prepare(filters);
    const { where, replacements } = buildWhere(f);
    const tabs = buildWhere(f, { skipStatus: true });
    const dir = order === "asc" ? "ASC" : "DESC";
    const column = SORTS[sort] || "b.id";
    const nullsLast = NULLABLE_SORTS.includes(column) ? `${EMPTY_WHEN[column] || `(${column} IS NULL)`}, ` : "";
    const orderBy = column === "b.id" ? `b.id ${dir}` : `${nullsLast}${column} ${dir}, b.id ${dir}`;
    const [rows, byStatus] = await Promise.all([
      /* Deferred join: the page's ids are chosen first on narrow rows (an index alone when it
         holds the filter and the sort - status / visit date), then only those rows are read. */
      select(
        `SELECT ${LIST_COLUMNS}, ${DISCOUNT_COLUMNS}
           FROM (SELECT b.id FROM dtm_booking b WHERE ${where} ORDER BY ${orderBy} LIMIT :limit OFFSET :offset) page
           JOIN dtm_booking b ON b.id = page.id ${CLOCK_JOINS}
          ORDER BY ${orderBy}`,
        { ...replacements, limit, offset },
      ),
      select(`SELECT b.booking_status AS status, COUNT(*) AS n FROM dtm_booking b WHERE ${tabs.where} GROUP BY b.booking_status`, tabs.replacements),
    ]);
    const chosen = filters.status && filters.status.length ? new Set(filters.status.map((s) => STATUS_CODES[s])) : null;
    const total = byStatus.reduce((n, r) => n + (!chosen || chosen.has(String(r.status)) ? Number(r.n) : 0), 0);
    return { rows, total, byStatus };
  },

  async count(filters) {
    const { where, replacements } = buildWhere(await prepare(filters));
    const [row] = await select(`SELECT COUNT(*) AS total FROM dtm_booking b WHERE ${where}`, replacements);
    return Number(row.total);
  },

  /**
   * The gift cards a page of bookings used, and what each card's history records for exactly those bookings: two
   * small reads bounded by the page (the history by its card, which is indexed, and the booking's row id).
   *
   * @param {number[]} cardIds - dtm_gift_card ids.
   * @param {string[]} bookingRows - The bookings' row ids, as the history's description holds them.
   * @returns {Promise<{cards: object[], history: object[]}>} The cards, and per card and booking the money used
   *   from it and the money put back on it.
   */
  async giftCards(cardIds, bookingRows) {
    const [cards, history] = await Promise.all([
      select("SELECT g.id, g.coupen_code, g.from_first_name, g.from_last_name, g.from_user_id, g.transaction_id FROM dtm_gift_card g WHERE g.id IN (:cardIds)", { cardIds }),
      select(
        `SELECT h.gift_id, TRIM(h.description) AS booking_row,
                SUM(CASE WHEN h.used_amount > 0 THEN h.used_amount ELSE 0 END) AS used,
                SUM(CASE WHEN h.used_amount < 0 THEN -h.used_amount ELSE 0 END) AS restored
           FROM dtm_gift_history h
          WHERE h.gift_id IN (:cardIds) AND TRIM(h.description) IN (:bookingRows)
          GROUP BY h.gift_id, TRIM(h.description)`,
        { cardIds, bookingRows },
      ),
    ]);
    return { cards, history };
  },

  /** One export chunk, keyset on the id. */
  async exportChunk(filters, { afterId, ascending, limit }) {
    const { where, replacements } = buildWhere(await prepare(filters));
    const keyset = afterId ? (ascending ? "AND b.id > :afterId" : "AND b.id < :afterId") : "";
    return select(
      `SELECT ${LIST_COLUMNS}, b.sub_total, b.sniffspace_fee, b.dog_fee, b.paid_from_other, b.discount_title, b.discount_type, b.discount_id,
              b.discount_rule_type, b.discount_liability, b.cancel_reason, b.space_address
         FROM dtm_booking b ${CLOCK_JOINS} WHERE ${where} ${keyset} ORDER BY b.id ${ascending ? "ASC" : "DESC"} LIMIT :limit`,
      { ...replacements, afterId, limit },
    );
  },

  /* ---- one booking ---- */

  /**
   * Reads what went through a payment provider for one booking and the fee the SS Bank sync recorded for it.
   * The fee counts only while the sync's own record still matches the payment (the same rule SS Bank uses).
   *
   * @param {number} id - The booking row id.
   * @returns {Promise<{external_cents: number, fee_cents: number|null}|null>} The amounts in cents; a null fee
   *   when it is not synced yet; null when the booking does not exist or this database has no payment-fee fields.
   */
  async providerCharge(id) {
    try {
      const [row] = await select(
        `SELECT ROUND(b.paid_from_other * 100) AS external_cents, CASE WHEN ${SYNCED_SQL} THEN b.ss_fee_cents END AS fee_cents
           FROM dtm_booking b WHERE b.id = :id`,
        { id },
      );
      return row ? { external_cents: Number(row.external_cents) || 0, fee_cents: row.fee_cents == null ? null : Number(row.fee_cents) } : null;
    } catch (error) {
      /* The payment-fee fields arrive with the SS Bank database update; before it there is no fee to show, and
         that is not a fault. Every other error is a real one and is passed on. */
      const code = error && error.original && error.original.code;
      if (code === "ER_BAD_FIELD_ERROR" || /no such column/i.test(String(error && error.message))) return null;
      throw error;
    }
  },
  async one(id) {
    /* The provider's charge rides on the record's own row (`provider_charge`), read beside it and not after it,
       so the page waits no longer and the price summary can show the actual profit (client, 22 Dec 2026). */
    const [[row], charge] = await Promise.all([select(
      `SELECT b.id, b.booking_id, b.space_id, b.space_name, b.space_address, b.space_owner_id, b.space_owner_name, b.booking_date, b.checkin_time,
              b.checkout_time, ${CLOCK_COLUMNS}, b.booking_status, b.user_id, b.user_name, b.gst, b.sniffspace_fee, b.dog_fee, b.service_fee,
              b.sub_total, b.total_price, b.transcation_id, b.payment_intent, b.booking_created_dt, b.comment, b.payment_method,
              b.paid_from_wallet, b.paid_from_other, b.cancel_reason, b.cancel_by, b.cancel_userid, b.ref_id, b.ref_booking_id, b.isinvitation,
              b.discount_id, b.discount_title, b.discount_liability, b.discount_type, b.discountamout, b.discount, b.coupen_type, b.discount_rule_type,
              b.adult_attend, b.adult_name, b.kid_attend, b.no_of_kid, b.completed_at, b.is_deleted,
              b.user_email AS guest_masked_email, b.space_owner_email AS host_masked_email,
              (SELECT u.firstname FROM dtm_user u WHERE u.id = b.user_id) AS guest_firstname,
              bookingHost.firstname AS host_firstname,
              (SELECT u.firstname FROM dtm_user u WHERE u.id = b.cancel_userid) AS canceller_firstname,
              CASE WHEN location.is_deleted IS NULL THEN location.id END AS space_exists
         FROM dtm_booking b ${CLOCK_JOINS} WHERE b.id = :id`,
      { id },
    ), queries.providerCharge(id)]);
    return row ? { ...row, provider_charge: charge } : null;
  },

  clockRecord: async (id) => (await select(`SELECT b.id, b.booking_id, b.user_id, b.space_id, b.space_owner_id, ${CLOCK_COLUMNS}
    FROM dtm_booking b ${CLOCK_JOINS} WHERE b.id = :id AND COALESCE(b.is_deleted, 0) = 0`, { id }))[0],
  priceDogs: (bookingKeys) => select(
    "SELECT bd.id, bd.booking_id, bd.dog_name, bd.dog_cost FROM dtm_booking_dog bd WHERE bd.booking_id IN (:ids) ORDER BY bd.id",
    { ids: bookingKeys },
  ),
  dogs: (id, code) =>
    select(
      `SELECT bd.id, bd.dog_id, bd.dog_name, bd.dog_gender, bd.dog_size, bd.dog_weight, bd.dog_cost, bd.dog_desexed, bd.dog_image_url, bd.vaccdetailsurl,
              (SELECT d.dog_image_url FROM dtm_dogs d WHERE d.id = bd.dog_id LIMIT 1) AS current_image
         FROM dtm_booking_dog bd WHERE bd.booking_id IN (:ids) ORDER BY bd.id`,
      { ids: [...new Set([Number(id), Number(code)].filter(n => Number.isSafeInteger(n) && n > 0))] },
    ),
  log: (id) => select("SELECT l.id, l.booking_status, l.total, l.transaction_id, l.log_date FROM dtm_booking_log l WHERE l.book_id = :id ORDER BY l.log_date, l.id", { id }),
  reschedules: (id) => select("SELECT r.id, r.reschedule_date, r.from_time, r.to_time, r.created FROM dtm_reschedule_log r WHERE r.booking_id = :id ORDER BY r.id", { id }),
  /* Reviews and chats key on the row id; for a while the new stack wrote the code instead
     (BUG-1428), so they are found by every key the app itself accepts (bookingKeyCandidates). */
  reviews: (keys) =>
    select(
      `SELECT r.id, r.review_type, r.rattings, r.review_text, r.status, r.display_anonymous, r.created_dt, r.user_id, r.space_dog_id,
              (SELECT u.firstname FROM dtm_user u WHERE u.id = r.user_id) AS author_firstname,
              (SELECT d.name FROM dtm_dogs d WHERE d.id = r.space_dog_id AND r.review_type = 0) AS dog_name
         FROM dtm_review r WHERE r.booking_id IN (:keys) ORDER BY r.review_type DESC, r.id`,
      { keys },
    ),
  /* Money rows key on the booking CODE (sniff-node bookingLedgerKey). booking_date tells which writer stored a line's
     created_date, so its real moment can be shown (ledger-clock.helper). */
  wallet: (key) => select("SELECT t.id, t.userid, t.type, t.description, t.amount, t.balance, t.created_date, t.booking_date FROM dtm_dog_transaction t WHERE t.booking_id = :key ORDER BY t.id", { key }),
  hostLedger: async (key, code, owner, id) => {
    const rows = await select("SELECT t.id, t.userid, t.type, t.description, t.amount, t.balance, t.is_paid, t.paid_date, t.created_date, t.booking_date, t.booking_id FROM dtm_transaction t WHERE t.userid = :owner AND t.booking_id IN (:keys) ORDER BY t.id", { owner, keys: [...new Set([String(key), String(code || key)])] });
    const scoped = await scopeHostRows(rows, { id, code, key, owner });
    return scoped.filter(row => !row.ownership_unconfirmed);
  },
  /* The admin money actions on one booking for its refund history (bookings.refundhistory.js): newest first, one more
     than the page so the answer can say there were more. The booking_id key keeps the read on one booking's rows. */
  refundActions: (id) =>
    select(
      "SELECT CAST(id AS CHAR) AS row_id, action, CAST(createdAt AS CHAR) AS created, metadata FROM dtm_booking_logs WHERE booking_id = :id AND actor_role = 'system' AND action IN (:actions) ORDER BY id DESC LIMIT :limit",
      { id, actions: [...REFUND_ACTIONS], limit: REFUND_HISTORY_MAX + 1 },
    ),
  /* The friends' bookings that joined this one, or - for a friend's booking - the booking it joined and the other friends. */
  linked: (row) =>
    select(
      `SELECT b.id, b.booking_id, b.booking_status, b.user_id, b.user_name, b.total_price, b.ref_id,
              (SELECT u.firstname FROM dtm_user u WHERE u.id = b.user_id) AS guest_firstname
         FROM dtm_booking b
        WHERE b.is_deleted = 0 AND b.id <> :id AND (b.ref_id = :id${Number(row.ref_id) > 0 ? " OR b.id = :parent OR b.ref_id = :parent" : ""})
        ORDER BY b.id`,
      { id: row.id, parent: Number(row.ref_id) || 0 },
    ),
  invitations: (id) => select("SELECT i.id, i.name, i.email, i.invite_status FROM dtm_user_invitation i WHERE i.booking_id = :id ORDER BY i.id", { id }),
  async chat(keys, guest, host) {
    const threads = "m.booking_id IN (:keys) AND m.dog_owner_id = :guest AND m.space_owner_id = :host";
    const [row] = await select(
      `SELECT COUNT(c.id) AS messages, MAX(c.chat_datetime) AS last_at, MIN(m.id) AS chat_id,
              (SELECT latest.timestamp FROM dtm_chat_master m JOIN dtm_chat_records latest ON latest.chat_id = m.id
                WHERE ${threads} ORDER BY latest.chat_datetime DESC, latest.id DESC LIMIT 1) AS last_epoch
         FROM dtm_chat_master m LEFT JOIN dtm_chat_records c ON c.chat_id = m.id
        WHERE ${threads}`,
      { keys, guest, host },
    );
    return row;
  },
};

module.exports = { queries, SORTS, STATUS_CODES, PAYMENT_CODES, REFUND_ACTIONS, REFUND_HISTORY_MAX, buildWhere, forgetDeleted,
  /* CHANGE-2826 - the booking calendar reads with the list's own columns and deleted-id rule. */
  select, LIST_COLUMNS, CLOCK_COLUMNS, CLOCK_JOINS, prepare };
