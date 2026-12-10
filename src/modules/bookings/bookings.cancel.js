// Cancelling a booking from the admin: the app's own cancellation (sniff-node
// cancelBookingHelper / cancelBookingRecord), done the way live's team does it by hand
// (owner, 26 Nov 2026 - "jo abhi hum live me manually karte hai ... usko is logic pr banao";
// this replaces the 24 Oct "refund to send by hand" design):
//   - the admin says on whose behalf - the guest or the host - and the app's refund and
//     3-hour rules decide the amounts (app/cancelRules.js, copied character for character);
//     the admin may change a refund (0 up to what was paid less the $1 Guest Booking Fee);
//   - the booking goes to 3 and its dtm_booking_log row too: a new '3' row, or a COMPLETED
//     visit's '4' row turned into '3' (each booking keeps two rows, 1+3 or 1+4);
//   - the gift card's share goes back onto the card; the rest of the refund is credited to
//     the guest's SniffBank (dtm_dog_transaction 'c', live's "Credit - booking cancellation
//     for ID <number>", balance + refund), and the cancel log row points at that credit;
//   - the host's earnings row in dtm_transaction, by the app's rules: a completed visit's
//     earnings taken back ('d'), the late-cancellation pay ('c') or commission ('d');
//   - nothing is sent to the guest or the host (owner, 26 Nov: "Tell the guest and the
//     host is told anything).
// Same locks as the app, by the same names and in the same order, so an admin
// cancellation and anything the app does to the same booking or wallet wait for
// each other; the booking row is re-read under a row lock before anything is written.
const crypto = require("crypto");
const { sequelize } = require("../../bootstrap/database");
const rules = require("./app/cancelRules");
const { hostEarnsCents, ledgerKey, STATUS_LABELS } = require("./bookings.helper");
const refunds = require("./bookings.refunds");
const lockHelper = require("../../helpers/lock.helper");
const log = require("../../helpers/log.helper");
const { siteNow, utcNow } = require("../../helpers/clock.helper");
const { identity } = require("../../services/identity.service");

const ok = (message, type, data) => ({ status: "1", code: 200, type, message, data });
const fail = (code, type, message, data = null) => ({ status: "0", code, type, message, data });

const SIDES = Object.freeze(["guest", "host"]);
/* The app's answer for a booking that has started (mod_api2 NO_CANCEL). The admin may still cancel it. */
const STARTED = "You can not cancel booking because booking already started.";
const FAR_FUTURE = new Date("2999-12-31T00:00:00.000Z");
const BUSY = "Someone else is changing this booking or one of its wallets right now. Please try again in a moment.";

const COLUMNS = `b.id, b.booking_id, b.space_id, b.space_name, b.space_address, b.space_owner_id, b.booking_date, b.checkin_time, b.checkout_time,
  b.booking_time_zone, b.booking_status, b.user_id, b.user_name, b.total_price, b.sub_total, b.service_fee, b.sniffspace_fee, b.dog_fee,
  b.payment_method, b.paid_from_wallet, b.paid_from_other, b.discount_id, b.discount_type, b.discount_liability, b.discountamout, b.discount_title, b.discount, b.coupen_type,
  b.ref_id, b.ref_booking_id, b.isinvitation, b.is_deleted, b.cancel_reason, b.cancel_by, b.cancel_userid,
  (SELECT u.firstname FROM dtm_user u WHERE u.id = b.user_id) AS guest_firstname`;

const cents = (v) => (v === null || v === undefined || v === "" ? 0 : Math.round(Number(v) * 100));
/* A raw INSERT / UPDATE answers [insertId, affectedRows] or [header, header] depending on the statement; read either. */
const insertIdOf = ([a, b]) => (typeof a === "number" ? a : a && a.insertId !== undefined ? Number(a.insertId) : b && b.insertId !== undefined ? Number(b.insertId) : 0);
const affectedOf = ([a, b]) => {
  for (const x of [b, a]) {
    if (typeof x === "number") return x;
    if (x && x.affectedRows !== undefined) return Number(x.affectedRows);
  }
  return 0;
};
const dollars = (c) => (c / 100).toFixed(2);
const isGift = (b) => ["gift", "giftcard"].includes(String(b.discount_type || "").trim().toLowerCase());

const loadBooking = async (id, { transaction, lock = false } = {}) => {
  const [rows] = await sequelize.query(`SELECT ${COLUMNS} FROM dtm_booking b WHERE b.id = :id${lock ? " FOR UPDATE" : ""}`, { replacements: { id }, transaction });
  return rows[0] || null;
};

/* The app cascades a parent's cancellation to its friends' bookings that are still open (ref_id = the parent's row id). */
const childrenOf = async (booking, { transaction, includeCancelled = false } = {}) => {
  if (rules.hasParentBookingReference(booking)) return [];
  /* A refund is recorded AFTER the cancellation (owner decision, 27 November 2026), by which time the friends'
     bookings are cancelled too - so the refund's own preview has to see them, while a cancellation
     still only looks at the ones it can cancel. */
  const open = includeCancelled ? "" : " AND b.booking_status NOT IN ('3', '4')";
  const [rows] = await sequelize.query(
    `SELECT ${COLUMNS} FROM dtm_booking b WHERE b.ref_id = :id AND b.id <> :id AND b.is_deleted = 0${open} ORDER BY b.id`,
    { replacements: { id: booking.id }, transaction },
  );
  return rows;
};

/* The space's clock inputs (BUG-2005): state, coordinates and the host's own zone, keyed by space id - as the app builds them. */
const clocksFor = async (bookings, { transaction } = {}) => {
  const spaceIds = [...new Set(bookings.map((b) => Number(b.space_id)).filter(Boolean))];
  if (!spaceIds.length) return new Map();
  const [spaces] = await sequelize.query("SELECT s.id, s.userid, s.state, s.latitude, s.longitude FROM dtm_spaces s WHERE s.id IN (:ids)", { replacements: { ids: spaceIds }, transaction });
  const hostIds = [...new Set(spaces.map((s) => Number(s.userid)).filter(Boolean))];
  const [hosts] = hostIds.length ? await sequelize.query("SELECT u.id, u.usertimezone FROM dtm_user u WHERE u.id IN (:ids)", { replacements: { ids: hostIds }, transaction }) : [[]];
  const zone = new Map(hosts.map((h) => [Number(h.id), String(h.usertimezone || "").trim()]));
  return new Map(spaces.map((s) => [Number(s.id), { state: s.state, latitude: s.latitude, longitude: s.longitude, hostUserTimeZone: zone.get(Number(s.userid)) }]));
};

/* What the host was credited when the booking completed (the completion cron's own "Booking id <code> Completed" rows). */
const completionCreditCents = async (b, { transaction } = {}) => {
  const code = String(b.booking_id || "").trim();
  if (!code) return 0;
  const [[row]] = await sequelize.query(
    "SELECT COALESCE(SUM(t.amount), 0) AS total FROM dtm_transaction t WHERE t.booking_id = :code AND t.type = 'c' AND t.description = :description",
    { replacements: { code, description: `Booking id ${code} Completed` }, transaction },
  );
  return cents(row.total);
};

/**
 * One booking's outcome by the app's rules, for one side.
 * A booking that has started (or completed) is still decided by the app's
 * money math - run on the same booking moved far into the future - and then the
 * app's rule for a cancellation inside 3 hours: the guest gets nothing back, a
 * host's cancellation still refunds the guest in full.
 */
const decide = (b, side, clocks, completionCredit) => {
  const isHost = side === "host";
  const completed = String(b.booking_status) === "4";
  let ctx = rules.buildBookingCancellationContext(b, 0, null, rules.resolveBookingCancellationTimeZone(b, clocks), isHost);
  let timing = "before";
  if (ctx.errorMessage) {
    timing = ctx.errorMessage === STARTED ? "started" : "unknown";
    const full = rules.buildBookingCancellationContext({ ...b, booking_date: FAR_FUTURE, checkin_time: "11:59 pm" }, 0, null, "0", isHost);
    ctx = {
      ...full,
      withinThreeHours: true,
      bookingTimeContext: null,
      refundAmount: isHost ? full.refundAmount : 0,
      giftCardRefundAmount: isHost ? full.giftCardRefundAmount : 0,
    };
  }
  const refundCents = cents(ctx.refundAmount);
  const giftCents = Math.min(cents(ctx.giftCardRefundAmount), refundCents);
  const fee = Math.max(cents(b.service_fee), 0);
  const coupon = isGift(b) ? 0 : Math.max(cents(b.discountamout), 0);
  /* The most the admin may refund: what the guest really paid less the $1 Guest Booking Fee (never refunded). */
  const capCents = Math.max(cents(b.sub_total) - fee - coupon, 0);
  const code = String(b.booking_id || "").trim();

  let host = { kind: "none", type: null, amount_cents: 0, description: "", note: "" };
  if (completed) {
    if (isHost) {
      const earned = hostEarnsCents(b);
      if (earned > 0 && completionCredit > 0) {
        host = { kind: "completed_reversal", type: "d", amount_cents: Math.min(earned, completionCredit), description: `Sniffspace - Debit for Booking id ${code} cancellation`, note: "The host's earnings from the completed visit are taken back." };
      } else {
        host = { ...host, note: "No completion credit was found for this booking in the host's earnings, so nothing is taken back." };
      }
    } else {
      host = { ...host, note: "Cancelled for the guest after the visit: the host keeps what they earned when it completed." };
    }
  } else if (ctx.withinThreeHours) {
    if (isHost) {
      const commission = cents(b.sniffspace_fee);
      if (commission > 0) host = { kind: "late_host_debit", type: "d", amount_cents: commission, description: `Booking cancel for ${String(b.space_name || "").trim()}`, note: "The host cancelled inside 3 hours of check-in, so the app charges them the commission." };
    } else {
      const earned = hostEarnsCents(b);
      if (earned > 0) host = { kind: "late_guest_credit", type: "c", amount_cents: earned, description: `Booking id ${code} cancelled by the guest within 3 hours - paid to host`, note: "The guest cancelled inside 3 hours of check-in, so the app pays the host as if the visit went ahead." };
    }
  }

  return {
    id: Number(b.id),
    code,
    status: String(b.booking_status),
    status_label: STATUS_LABELS[{ 1: "upcoming", 3: "cancelled", 4: "completed" }[String(b.booking_status)] || "other"],
    completed,
    timing,
    within_three_hours: Boolean(ctx.withinThreeHours),
    minutes_before_start: ctx.bookingTimeContext ? ctx.bookingTimeContext.minutesBeforeStart : null,
    refund: {
      rule_cents: refundCents,
      gift_card_cents: giftCents,
      /* What the guest's SniffBank is credited: the refund less the gift card's share. */
      wallet_cents: refundCents - giftCents,
      cap_cents: capCents,
      gift_card_used_cents: isGift(b) ? Math.max(cents(b.discountamout), 0) : 0,
      rule_note: refundCents === 0 && !isHost && ctx.withinThreeHours ? "The app gives a guest nothing back inside 3 hours of check-in." : "",
    },
    host,
  };
};

/*
 * What the guest paid for this booking, in cents, worked out HERE from the booking row
 * (owner decision, 27 November 2026: the popup's figures are worked out by the server, not in
 * the browser). The popup shows these figures beside the refund it is about to write, so the
 * admin can check the amount a support email asks for against what was really paid - and
 * so the two can never drift apart, being the same row and the same rules.
 */
const paidSummary = (b) => {
  /* The SAME derivation as the booking's own page (bookings.helper shapeRecord), so the
     popup and the record can never disagree: total_price is the price BEFORE a discount,
     what the guest paid is that less the discount, and a gift card's share still reaches
     Sniffspace. */
  const total = Math.max(cents(b.total_price), 0);
  const guestFee = Math.max(cents(b.service_fee), 0);
  const dogFee = Math.max(cents(b.dog_fee), 0);
  const commission = Math.max(cents(b.sniffspace_fee), 0);
  const discount = Math.max(cents(b.discountamout), 0);
  const paid = Math.max(total - discount, 0);
  const received = isGift(b) ? total : paid;
  const hostEarns = Math.max(hostEarnsCents(b), 0);
  return {
    /* The space's own charge: the order value less the $1 fee and any extra-dog fee. */
    booking_cents: Math.max(total - guestFee - dogFee, 0),
    dog_fee_cents: dogFee,
    /* "Total ({currency})" in the app: the breakdown's own total, before the discount. */
    total_cents: total,
    guest_fee_cents: guestFee,
    discount_cents: discount,
    discount_title: b.discount_title || "",
    discount_kind: discount > 0 ? (isGift(b) ? "gift" : "coupon") : null,
    /* Who carries a coupon: '2' means the host does, so it comes off their share (BUG-2659). */
    discount_host_pays: discount > 0 && !isGift(b) && String(b.discount_liability || "").trim() === "2",
    /* "Total Order Value ({currency})" in the app: what the guest really paid. */
    paid_cents: paid,
    wallet_cents: Math.max(cents(b.paid_from_wallet), 0),
    other_cents: Math.max(cents(b.paid_from_other), 0),
    /* "Your Earnings" in the app. */
    host_earns_cents: hostEarns,
    commission_cents: commission,
    /*
     * What Sniffspace is left with: what it received less the host's share - the $1 fee plus
     * the commission and any extra-dog fee, less a discount Sniffspace itself funded. NOT
     * floored at zero: on a booking where Sniffspace paid for the discount it really can keep
     * nothing, or less than nothing, and flattening that to $0.00 would hide it. Same
     * expression as the booking's own page (bookings.helper shapeRecord).
     */
    sniffspace_keeps_cents: received - hostEarns,
  };
};

/* Everything a cancellation of this booking would touch, read fresh. */
const planFor = async (id, side, { transaction, allowCancelled = false } = {}) => {
  const b = await loadBooking(id, { transaction });
  if (!b || Number(b.is_deleted)) return fail(404, "not_found", "That booking does not exist.");
  /* The WRITE path keeps this guard (see cancel()); only a read may look at a cancelled booking,
     because the refund is now recorded after the cancellation. */
  if (!allowCancelled && String(b.booking_status) === "3") return fail(409, "already_cancelled", "This booking is already cancelled.");
  const friends = await childrenOf(b, { transaction, includeCancelled: allowCancelled });
  const all = [b, ...friends];
  const clocks = await clocksFor(all, { transaction });
  const targets = [];
  for (const x of all) {
    const credit = String(x.booking_status) === "4" ? await completionCreditCents(x, { transaction }) : 0;
    targets.push({ booking: x, decision: decide(x, side, clocks, credit) });
  }
  let parentUserId = 0;
  const refId = rules.getValidBookingRefId(b);
  if (refId) {
    const [[parent]] = await sequelize.query("SELECT b.user_id FROM dtm_booking b WHERE b.id = :id", { replacements: { id: refId }, transaction });
    parentUserId = parent ? Number(parent.user_id) : 0;
  }
  const fingerprint = crypto
    .createHash("sha256")
    .update(JSON.stringify([side, ...targets.map(({ decision: d }) => [d.id, d.status, d.refund.rule_cents, d.refund.gift_card_cents, d.host.kind, d.host.amount_cents])]))
    .digest("hex")
    .slice(0, 32);
  return ok("Cancellation", "booking_cancellation", { targets, fingerprint, parentUserId });
};

/** What cancelling would do, for the popup - nothing is written. `revealed`: this session has entered its access
    code; only then are real surnames and emails read (as on the booking's own page). */
const preview = async (id, side, revealed = false) => {
  /* Nothing is written, and the booking may already be cancelled: the refund comes after the cancel. */
  const plan = await planFor(id, side, { allowCancelled: true });
  if (plan.status !== "1") return plan;
  const { targets, fingerprint } = plan.data;
  const people = [...new Set(targets.flatMap(({ booking: b }) => [b.user_id, b.space_owner_id]).filter(Boolean).map(Number))];
  const lookup = revealed ? await identity.lookup(people, { exact: true }) : null;
  const real = (pid) => (lookup && lookup.ok ? lookup.byId.get(Number(pid)) : null);
  const person = (pid, first) => (pid ? { id: Number(pid), name: [String(first || "").trim(), real(pid) && real(pid).lastname].filter(Boolean).join(" ") || `Customer ${pid}`, email: real(pid) ? real(pid).email || null : null } : null);
  return ok("What cancelling would do", "booking_cancellation_preview", {
    side,
    fingerprint,
    bookings: targets.map(({ booking: b, decision }, i) => ({ ...decision, role: i === 0 ? "main" : "friend", guest: person(b.user_id, b.guest_firstname || b.user_name), space_name: b.space_name || "", date: b.booking_date instanceof Date && !Number.isNaN(b.booking_date.getTime()) ? b.booking_date.toISOString().slice(0, 10) : null, from: b.checkin_time || "", to: b.checkout_time || "", payment_method: String(b.payment_method ?? ""), paid: paidSummary(b) })),
    notice:
      !lookup || lookup.ok
        ? null
        : lookup.reason === "locked" || lookup.reason === "access_ended"
          ? "Enter your access code again to see real names and emails."
          : "Real names and emails could not be loaded from the sign-in service right now.",
  });
};

class Refused extends Error {
  constructor(answer) {
    super(answer.message);
    this.answer = answer;
  }
}

/* The app's activity row for each person on the booking, written by the admin (actor "system"). */
const writeBookingActivity = async ({ booking, action, summary, changes, metadata, transaction }) => {
  const people = [...new Set([Number(booking.user_id), Number(booking.space_owner_id)].filter(Boolean))];
  for (const userId of people) {
    await sequelize.query(
      `INSERT INTO dtm_booking_logs (booking_id, user_id, actor_role, action, summary, changes, metadata, createdAt)
       VALUES (:bookingId, :userId, 'system', :action, :summary, :changes, :metadata, :createdAt)`,
      {
        replacements: { bookingId: booking.id, userId, action, summary: String(summary).slice(0, 500), changes: changes ? JSON.stringify(changes) : null, metadata: JSON.stringify(metadata), createdAt: utcNow() },
        transaction,
      },
    );
  }
};

/* The host's earnings ledger, the app's way: the running balance from their latest row, the new row on top. */
const writeHostEntry = async ({ booking, entry, transaction, receipt = false }) => {
  const hostId = Number(booking.space_owner_id);
  const [[last]] = await sequelize.query("SELECT t.balance FROM dtm_transaction t WHERE t.userid = :hostId ORDER BY t.id DESC LIMIT 1 FOR UPDATE", { replacements: { hostId }, transaction });
  const before = cents(last && last.balance);
  const balance = entry.type === "c" ? before + entry.amount_cents : before - entry.amount_cents;
  const inserted = await sequelize.query(
    `INSERT INTO dtm_transaction (userid, booking_id, type, description, amount, liablities_amount, balance, is_paid, booking_date, created_date, user_time_zone)
     VALUES (:hostId, :code, :type, :description, :amount, 0, :balance, '0', :bookingDate, :createdDate, :zone)`,
    {
      replacements: {
        hostId,
        code: String(ledgerKey(booking)),
        type: entry.type,
        description: entry.description,
        amount: dollars(entry.amount_cents),
        balance: dollars(balance),
        bookingDate: booking.booking_date instanceof Date && !Number.isNaN(booking.booking_date.getTime()) ? booking.booking_date : siteNow(),
        createdDate: utcNow(),
        zone: String(booking.booking_time_zone || "").trim() || null,
      },
      transaction,
    },
  );
  const rowId = insertIdOf(inserted);
  return receipt ? {row_id:rowId,before_cents:before,balance_cents:balance} : rowId;
};

/* The gift card's share goes back onto the card, as the app does (giftCardRefund.service): used balance down, a signed history row. */
const restoreGiftCard = async ({ booking, amountCents, transaction }) => {
  const giftId = Number(booking.discount_id || 0);
  if (!giftId || amountCents <= 0) return 0;
  const [[card]] = await sequelize.query(
    `SELECT g.id, g.used_balance, g.to_user_id, g.to_first_name, g.to_last_name, g.to_email, g.from_number, g.from_user_id, g.from_first_name, g.from_last_name,
            g.from_email, g.coupen_code, g.created, g.expire_date
       FROM dtm_gift_card g WHERE g.id = :giftId FOR UPDATE`,
    { replacements: { giftId }, transaction },
  );
  if (!card) throw new Refused(fail(409, "gift_card_missing", "The gift card this booking used no longer exists, so its share cannot be put back. Nothing was changed."));
  const used = Math.max(cents(card.used_balance), 0);
  const restored = Math.min(amountCents, used);
  if (restored <= 0) return 0;
  await sequelize.query("UPDATE dtm_gift_card SET used_balance = :used WHERE id = :giftId", { replacements: { used: dollars(used - restored), giftId }, transaction });
  await sequelize.query(
    `INSERT INTO dtm_gift_history (gift_id, user_id, description, used_amount, to_first_name, to_last_name, to_email, from_number, from_user_id, from_first_name,
                                  from_last_name, from_email, coupen_code, start_date, end_date, created)
     VALUES (:giftId, :userId, :description, :used, :toFirst, :toLast, :toEmail, :fromNumber, :fromUser, :fromFirst, :fromLast, :fromEmail, :code, :start, :end, :created)`,
    {
      replacements: {
        giftId,
        userId: Number(card.to_user_id || 0),
        description: String(booking.id),
        used: -(restored / 100),
        toFirst: card.to_first_name || null,
        toLast: card.to_last_name || null,
        toEmail: card.to_email || null,
        fromNumber: card.from_number || null,
        fromUser: Number(card.from_user_id || 0) || null,
        fromFirst: card.from_first_name || null,
        fromLast: card.from_last_name || null,
        fromEmail: card.from_email || null,
        code: card.coupen_code || null,
        start: card.created || null,
        end: card.expire_date || null,
        created: siteNow(),
      },
      transaction,
    },
  );
  return restored;
};

/*
 * The booking's cancel row: a new '3' row, or - for a completed booking - its '4' row turned into
 * '3' (the owner's manual process: each booking keeps two rows, 1+3 or 1+4). `total` is the
 * amount credited to the guest's SniffBank and `transaction_id` that credit row (0 when nothing
 * was credited), the way the app's own cancellations point at theirs.
 */
const writeCancelLogRow = async ({ booking, totalCents, transactionId, completed, transaction }) => {
  const total = dollars(totalCents);
  if (completed) {
    const [[four]] = await sequelize.query("SELECT l.id FROM dtm_booking_log l WHERE l.book_id = :id AND l.booking_status = '4' ORDER BY l.id DESC LIMIT 1 FOR UPDATE", { replacements: { id: booking.id }, transaction });
    if (four) {
      await sequelize.query("UPDATE dtm_booking_log SET booking_status = '3', total = :total, transaction_id = :transactionId, log_date = :logDate WHERE id = :logId", {
        replacements: { total, transactionId, logDate: siteNow(), logId: four.id },
        transaction,
      });
      return { id: Number(four.id), replaced_completed_row: true };
    }
  }
  const inserted = await sequelize.query(
    "INSERT INTO dtm_booking_log (book_id, transaction_id, booking_status, total, log_date) VALUES (:id, :transactionId, '3', :total, :logDate)",
    { replacements: { id: booking.id, transactionId, total, logDate: siteNow() }, transaction },
  );
  return { id: insertIdOf(inserted), replaced_completed_row: false };
};

/**
 * One booking's cancellation, inside the caller's transaction and locks (owner, 26 Nov 2026 -
 * live's manual process): the booking to 3; the gift card's share back onto the card; the rest
 * of the refund credited to the guest's SniffBank; the host's row by the app's rules; the cancel
 * log row pointing at the credit; the activity notes the booking's page reads.
 * @returns {Promise<{refundCents: number, giftRestored: number, credited: number, walletRow: number|null, walletBalanceCents: number|null, hostRow: number|null, logRow: {id: number, replaced_completed_row: boolean}, before: object}>}
 */
const applyCancellation = async ({ booking: b, decision, refundCents, body, actor, adminName, cancelUserInfo, transaction }) => {
  const before = { booking_status: String(b.booking_status), cancel_reason: b.cancel_reason || null, cancel_by: b.cancel_by || null, cancel_userid: b.cancel_userid || null };
  const updated = await sequelize.query(
    `UPDATE dtm_booking SET booking_status = '3', cancel_reason = :reason, cancel_userid = :adminId, cancel_by = :side, cancel_userinfo = :info
      WHERE id = :id AND booking_status = :expected`,
    { replacements: { reason: body.reason, adminId: actor.id, side: body.side, info: cancelUserInfo, id: b.id, expected: decision.status }, transaction },
  );
  if (affectedOf(updated) !== 1) throw new Refused(fail(409, "changed", "This booking has changed. Please check the cancellation again."));

  const giftAsked = Math.min(isGift(b) ? decision.refund.gift_card_used_cents : 0, refundCents);
  const giftRestored = await restoreGiftCard({ booking: b, amountCents: giftAsked, transaction });
  const credited = refundCents - giftRestored;
  const wallet = credited > 0 ? await refunds.creditGuestWallet({ booking: b, amountCents: credited, transaction }) : null;
  let hostRow = null;
  if (body.host_change !== false && decision.host.kind !== "none" && decision.host.amount_cents > 0) {
    hostRow = await writeHostEntry({ booking: b, entry: decision.host, transaction });
  }
  const logRow = await writeCancelLogRow({ booking: b, totalCents: credited, transactionId: wallet ? wallet.rowId : 0, completed: decision.completed, transaction });
  const metadata = {
    by: "admin",
    admin_id: actor.id,
    admin_name: adminName,
    side: body.side,
    was: before.booking_status,
    refund_cents: refundCents,
    refund_rule_cents: decision.refund.rule_cents,
    gift_card_restored_cents: giftRestored,
    wallet_credit_cents: credited,
    wallet_row: wallet ? wallet.rowId : null,
    host_entry: hostRow ? { kind: decision.host.kind, type: decision.host.type, amount_cents: decision.host.amount_cents, row_id: hostRow } : { kind: body.host_change === false && decision.host.kind !== "none" ? "skipped_by_admin" : "none" },
    cancel_log_row: logRow.id,
    completed_log_row_replaced: logRow.replaced_completed_row,
  };
  await writeBookingActivity({
    booking: b,
    action: "CANCEL",
    summary: `Booking cancelled by an admin for the ${body.side}: ${body.reason}`,
    changes: [{ old: before, new: { booking_status: "3", cancel_reason: body.reason, cancel_by: body.side, cancel_userid: actor.id } }],
    metadata,
    transaction,
  });
  if (wallet) {
    /* The booking's page reads a refund's outcome from this note (the same one "Mark as sent" writes). */
    await writeBookingActivity({
      booking: b,
      action: "REFUND_SENT",
      summary: `Refund of $${dollars(credited)} credited to the guest's SniffBank when the booking was cancelled`,
      changes: null,
      metadata: { by: "admin", admin_id: actor.id, admin_name: adminName, method: "credit", reference: "", note: "Credited when the booking was cancelled", amount_cents: credited, recorded_cents: credited, credit_row: wallet.rowId, debit_row: null, at_cancel: true },
      transaction,
    });
  }
  return { refundCents, giftRestored, credited, walletRow: wallet ? wallet.rowId : null, walletBalanceCents: wallet ? wallet.balanceCents : null, hostRow, logRow, before };
};

/**
 * Cancels the booking (and its friends' open bookings), on the side the admin chose.
 * @param {number} id
 * @param {{side: string, reason: string, refunds?: Object<string, number>, host_change?: boolean, fingerprint: string}} body
 * @param {{id: number, user: object}} actor
 */
const cancel = async (id, body, actor) => {
  const first = await loadBooking(id);
  if (!first || Number(first.is_deleted)) return fail(404, "not_found", "That booking does not exist.");
  if (String(first.booking_status) === "3") return fail(409, "already_cancelled", "This booking is already cancelled.");
  const root = rules.getValidBookingRefId(first) || Number(first.id);

  const [[adminRow]] = await sequelize.query("SELECT u.firstname, u.lastname, u.email, u.mobile FROM dtm_user u WHERE u.id = :id", { replacements: { id: actor.id } });
  const adminName = log.displayName(actor.user) || `Admin ${actor.id}`;
  /* The app stores the canceller's {name, email, mobile} - live's shape, the local (masked) values. */
  const cancelUserInfo = JSON.stringify({
    name: [adminRow && adminRow.firstname, adminRow && adminRow.lastname].filter(Boolean).join(" ").trim(),
    email: (adminRow && adminRow.email) || "",
    mobile: (adminRow && adminRow.mobile) || "",
  });

  const outcome = await lockHelper.withNamedLocks([`booking-family:${root}`], BUSY, async (lockConnection) => {
    const plan = await planFor(id, body.side);
    if (plan.status !== "1") return plan;
    const { targets, fingerprint, parentUserId } = plan.data;
    if (fingerprint !== body.fingerprint) {
      return fail(409, "changed", "Something changed since you opened this (the 3-hour mark may have passed, or a friend's booking changed). Please check the cancellation again.", null);
    }
    /* The admin's refund for each booking: the rule's amount unless they set another, never above what was paid less the $1 fee. */
    const overrides = body.refunds || {};
    const known = new Set(targets.map(({ decision: d }) => String(d.id)));
    const stray = Object.keys(overrides).find((k) => !known.has(k));
    if (stray) return fail(400, "refund_not_in_cancellation", `Booking ${stray} is not part of this cancellation, so it cannot be given a refund here.`);
    for (const { decision: d } of targets) {
      const asked = overrides[String(d.id)];
      if (asked === undefined) continue;
      if (!Number.isInteger(asked) || asked < 0 || asked > d.refund.cap_cents) {
        return fail(400, "refund_too_large", `The refund for booking #${d.code} must be between $0.00 and $${dollars(d.refund.cap_cents)} - what the guest paid, less the $1 Guest Booking Fee, which is never refunded.`);
      }
    }
    const moneyKeys = [
      ...new Set(
        targets.flatMap(({ booking: b }) => [`wallet:${Number(b.user_id)}`, `wallet:host:${Number(b.space_owner_id)}`, ...(isGift(b) && Number(b.discount_id) ? [`giftcard:${Number(b.discount_id)}`] : [])]),
      ),
    ].sort();

    return lockHelper.withNamedLocks(moneyKeys, BUSY, async () => {
      const done = [];
      try {
        await sequelize.transaction(async (transaction) => {
          for (const [index, { booking: seen, decision }] of targets.entries()) {
            const b = await loadBooking(seen.id, { transaction, lock: true });
            /* Re-checked under the row lock: a friend's booking another request just cancelled is skipped (never refunded twice); anything else that moved stops everything. */
            if (b && String(b.booking_status) === "3" && index > 0) continue;
            const same =
              b &&
              !Number(b.is_deleted) &&
              String(b.booking_status) === decision.status &&
              Number(b.user_id) === Number(seen.user_id) &&
              Number(b.space_owner_id) === Number(seen.space_owner_id) &&
              Number(b.space_id || 0) === Number(seen.space_id || 0) &&
              Number(b.discount_id || 0) === Number(seen.discount_id || 0) &&
              String(b.discount_type || "") === String(seen.discount_type || "");
            if (!same) throw new Refused(fail(409, "changed", "This booking has changed. Please check the cancellation again."));

            const asked = overrides[String(decision.id)];
            const refundCents = asked === undefined ? decision.refund.rule_cents : asked;
            const result = await applyCancellation({ booking: b, decision, refundCents, body, actor, adminName, cancelUserInfo, transaction });
            done.push({ booking: { ...b, parent_user_id: parentUserId }, decision, ...result });
          }
          if (!done.length) throw new Refused(fail(409, "already_cancelled", "This booking is already cancelled."));
          /* Invitations point at booking row ids; the app removes them with the booking. */
          await sequelize.query("DELETE FROM dtm_user_invitation WHERE booking_id IN (:ids)", { replacements: { ids: done.map((d) => Number(d.booking.id)) }, transaction });
        });
      } catch (error) {
        if (error instanceof Refused) return error.answer;
        throw error;
      }
      return ok("Cancelled", "booking_cancelled", { done });
    }, { on: lockConnection });
  });
  if (outcome.status !== "1") return outcome;
  const { done } = outcome.data;

  /* After the commit: the site log. It cannot turn a done cancellation into a failure. Nothing is sent to the guest or the host (owner, 26 Nov). */
  for (const d of done) {
    await log.writeActivity({
      user: actor.user,
      logType: "Booking Cancelled",
      description: `Booking #${d.decision.code} cancelled by ${adminName} for the ${body.side}. Refund credited to the guest's SniffBank: $${dollars(d.credited)}${d.giftRestored ? `; $${dollars(d.giftRestored)} put back on the gift card` : ""}${d.hostRow ? `; host ${d.decision.host.type === "c" ? "credited" : "debited"} $${dollars(d.decision.host.amount_cents)}` : ""}. Reason: ${body.reason}`,
      oldData: d.before,
      newData: { booking_status: "3", cancel_by: body.side, refund_credited: dollars(d.credited), wallet_row: d.walletRow, gift_card_restored: dollars(d.giftRestored), host_entry_row: d.hostRow },
      spaceName: d.booking.space_name || null,
    });
  }

  return ok(done.length > 1 ? `Cancelled ${done.length} bookings.` : "The booking is cancelled.", "booking_cancelled", {
    side: body.side,
    bookings: done.map((d) => ({
      id: Number(d.booking.id),
      code: d.decision.code,
      refund_cents: d.refundCents,
      gift_card_restored_cents: d.giftRestored,
      wallet_credit_cents: d.credited,
      wallet_balance_cents: d.walletBalanceCents,
      host_entry: d.hostRow ? { kind: d.decision.host.kind, type: d.decision.host.type, amount_cents: d.decision.host.amount_cents } : null,
      completed_log_row_replaced: d.logRow.replaced_completed_row,
    })),
  });
};

module.exports = {
  preview,
  cancel,
  applyCancellation,
  decide,
  planFor,
  insertIdOf,
  affectedOf,
  SIDES,
  STARTED,
  /* Shared with the status-only Cancel booking (bookings.cancelonly), so live's booking-side
     rules - the 1+3 / 1+4 log row, the family of friends' bookings, the activity notes - have
     one implementation and cannot drift between the two actions. */
  loadBooking,
  childrenOf,
  writeCancelLogRow,
  writeBookingActivity,
  paidSummary,
  writeHostEntry,
  /* The gift card put-back (the app's giftCardRefund.service shape), shared with the automatic settlement. */
  restoreGiftCard,
  COLUMNS,
  BUSY,
};
