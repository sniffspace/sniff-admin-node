// Credit the host for a booking WITHOUT refunding the guest (owner, 27 Nov 2026).
// Shape 1 of docs/ADMIN-MONEY-ACTIONS-CONCEPT.md - the support requests that read
// "add credit to the host, not to refund to Guest": booking 50044491 ($24.00) and
// 50046486 ($18.00, asked for as "deducting $1 service change and 20% sniffspace fees",
// which is the app's own host share).
//   - ONE dtm_transaction 'c' row for the space's host, left unpaid so it joins their
//     next payout, exactly the shape the team types by hand;
//   - the booking's status, its dtm_booking_log row and the guest's wallet are NOT
//     touched - this is the mirror of a guest refund with the host untouched;
//   - the running balance is read from the host's newest row under the app's own
//     wallet:host:<id> lock and computed here. A typed balance is never accepted: one
//     hand-made row passed "1,274.2" and MySQL stored 1.00 (see the spec, 3.1);
//   - the description is one of live's own wordings with the booking number templated
//     in, or the admin's own words; the number is never typed, because a hand-made row
//     once named the wrong booking;
//   - nothing is sent to anybody.
const { sequelize } = require("../../bootstrap/database");
const { ledgerKey } = require("./bookings.helper");
const settlement = require("./bookings.settlement");
const { insertIdOf } = require("./bookings.cancel");
const lockHelper = require("../../helpers/lock.helper");
const log = require("../../helpers/log.helper");
const { siteNow, utcNow } = require("../../helpers/clock.helper");

const ok = (message, type, data) => ({ status: "1", code: 200, type, message, data });
const fail = (code, type, message, data = null) => ({ status: "0", code, type, message, data });

const BUSY = "Someone else is changing this host's earnings right now. Please try again in a moment.";
const DESCRIPTION_MAX = 255;

const cents = (v) => (v === null || v === undefined || v === "" ? 0 : Math.round(Number(v) * 100));
const dollars = (c) => (c / 100).toFixed(2);
const isRealDate = (d) => d instanceof Date && !Number.isNaN(d.getTime());

/** Suggested descriptions for new host ledger entries, with the booking reference filled in. */
const DESCRIPTIONS = Object.freeze([
  { key: "credited_cancelation", seen: "2026-09-30", text: (code) => `Cancellation credit for booking #${code}` },
  { key: "amount_credited", seen: "2026-09-29", text: (code) => `Credit for booking #${code}` },
]);

const COLUMNS = `b.id, b.booking_id, b.space_id, b.space_name, b.space_owner_id, b.booking_date, b.booking_time_zone, b.booking_status,
  b.user_id, b.total_price, b.sub_total, b.service_fee, b.sniffspace_fee, b.dog_fee, b.discount_id, b.discount_type,
  b.discount_liability, b.discountamout, b.is_deleted`;

const loadBooking = async (id, { transaction, lock = false } = {}) => {
  const [rows] = await sequelize.query(`SELECT ${COLUMNS} FROM dtm_booking b WHERE b.id = :id${lock ? " FOR UPDATE" : ""}`, { replacements: { id }, transaction });
  return rows[0] || null;
};

/* The completion cron's own credit, which is NOT an admin's doing and must not block one. */
const completionDescription = (code) => `Booking id ${code} Completed`;

/**
 * Any host credit an admin has already added for this booking: every 'c' row on the
 * booking except the completion cron's. Keeps the no-double rule honest even when the
 * admin typed their own words, because it never matches on the wording.
 */
const existingAdminCredit = async (booking, { transaction } = {}) => {
  const key = String(ledgerKey(booking));
  if (String(booking.booking_id || "").trim() !== key) {
    const rows = await settlement.hostRows(booking, transaction);
    return rows.find(row => row.type === "c" && row.description !== completionDescription(booking.booking_id)) || null;
  }
  const code = String(booking.booking_id || "").trim();
  if (!code) return null;
  const [rows] = await sequelize.query(
    `SELECT t.id, t.amount, t.description, t.created_date FROM dtm_transaction t
      WHERE t.booking_id = :code AND t.userid = :hostId AND t.type = 'c' AND t.description <> :completion
      ORDER BY t.id DESC LIMIT 1`,
    { replacements: { code, hostId: Number(booking.space_owner_id), completion: completionDescription(code) }, transaction },
  );
  return rows[0] || null;
};

/** The host's newest row, locked, so the balance this action writes cannot be overtaken. */
const lockNewestBalance = async (hostId, transaction) => {
  const [[last]] = await sequelize.query("SELECT t.id, t.balance FROM dtm_transaction t WHERE t.userid = :hostId ORDER BY t.id DESC LIMIT 1 FOR UPDATE", {
    replacements: { hostId },
    transaction,
  });
  return { rowId: last ? Number(last.id) : 0, balanceCents: cents(last && last.balance) };
};

/**
 * What crediting the host would do, with nothing written: the amount the app's own rule
 * gives, what the guest paid, whether a credit is already there, and live's wordings.
 */
const preview = async (bookingId) => {
  const booking = await loadBooking(bookingId);
  if (!booking || Number(booking.is_deleted)) return fail(404, "not_found", "That booking does not exist.");
  const hostId = Number(booking.space_owner_id || 0);
  if (!hostId) return fail(409, "no_host", "This booking has no host on it, so there is nobody to credit.");

  const code = String(booking.booking_id || "").trim();
  const existing = await existingAdminCredit(booking);
  const { rowId, balanceCents } = await (async () => {
    const [[last]] = await sequelize.query("SELECT t.id, t.balance FROM dtm_transaction t WHERE t.userid = :hostId ORDER BY t.id DESC LIMIT 1", { replacements: { hostId } });
    return { rowId: last ? Number(last.id) : 0, balanceCents: cents(last && last.balance) };
  })();

  /* The host's share of the booking (the completion cron's calculateHostTransaction: total less the
     $1 guest fee, the commission and any dog fee, less a coupon the host carries), less what the
     host still holds from this visit - so a host already paid is never proposed the same money
     twice (owner, 8 December 2026). The admin may still type any amount up to the ceiling. */
  const [prior, rows] = await Promise.all([settlement.posted(booking), settlement.hostRows(booking)]);
  const share = settlement.amounts(booking).hostCredit;
  const held = Math.max(0, settlement.hostReceived(rows) - settlement.hostDebited(rows, prior));
  /* A shared friend code whose completion credit cannot be placed on this visit: the host may
     already hold the share, so nothing is proposed and the screen says why. */
  const unclear = rows.some(row => row.completion_unclear);
  const proposed = unclear ? 0 : Math.max(0, share - held);
  return ok("This is what crediting the host would do.", "host_credit_preview", {
    booking: { id: Number(booking.id), code, space_id: Number(booking.space_id), space_name: booking.space_name, status: String(booking.booking_status) },
    host: { id: hostId, balance_cents: balanceCents, last_row_id: rowId },
    amount: { proposed_cents: proposed, share_cents: share, held_cents: held, held_unclear: unclear, max_cents: Math.max(cents(booking.total_price), 0), paid_cents: Math.max(cents(booking.total_price), 0) },
    descriptions: DESCRIPTIONS.map((d) => ({ key: d.key, seen: d.seen, text: d.text(code) })),
    already_credited: existing
      ? { row_id: Number(existing.id), amount_cents: cents(existing.amount), description: existing.description, created_date: existing.created_date }
      : null,
    guest_untouched: true,
    sends_nothing: true,
  });
};

/**
 * Writes the one credit row. The guest, the booking's status and its log are untouched.
 * @param {number} bookingId
 * @param {{amount_cents: number, description: string, last_row_id: number, note?: string}} body
 */
const credit = async (bookingId, body, actor) => {
  const adminName = log.displayName(actor.user) || `Admin ${actor.id}`;
  const description = String(body.description || "");
  if (!description.trim()) return fail(400, "description_required", "Please say what this credit is for - it is written onto the host's ledger.");
  if (description.length > DESCRIPTION_MAX) return fail(400, "description_too_long", `The description cannot be longer than ${DESCRIPTION_MAX} characters.`);

  const booking = await loadBooking(bookingId);
  if (!booking || Number(booking.is_deleted)) return fail(404, "not_found", "That booking does not exist.");
  const hostId = Number(booking.space_owner_id || 0);
  if (!hostId) return fail(409, "no_host", "This booking has no host on it, so there is nobody to credit.");

  const result = await lockHelper.withNamedLocks([`wallet:host:${hostId}`], BUSY, async () => {
    try {
      return await sequelize.transaction(async (transaction) => {
        const b = await loadBooking(bookingId, { transaction, lock: true });
        if (!b || Number(b.is_deleted)) return fail(404, "not_found", "That booking does not exist.");

        const already = await existingAdminCredit(b, { transaction });
        if (already) {
          return fail(409, "already_credited", `This host has already been credited $${dollars(cents(already.amount))} for this booking. Look at their earnings before adding another.`, {
            row_id: Number(already.id),
            amount_cents: cents(already.amount),
          });
        }

        const paid = Math.max(cents(b.total_price), 0);
        if (body.amount_cents > paid) return fail(400, "amount_too_large", `The credit cannot be more than the booking's total of $${dollars(paid)}.`);

        const { rowId, balanceCents } = await lockNewestBalance(hostId, transaction);
        /* The admin acts on what they were shown: if the ledger moved meanwhile, they look again. */
        if (Number(body.last_row_id) !== rowId) {
          return fail(409, "changed", "This host's earnings have changed since you opened this (a payout or another entry was added). Please look again before crediting.");
        }

        const balance = balanceCents + body.amount_cents;
        const inserted = await sequelize.query(
          `INSERT INTO dtm_transaction (userid, booking_id, type, description, amount, liablities_amount, balance, is_paid, booking_date, created_date, user_time_zone)
           VALUES (:hostId, :code, 'c', :description, :amount, 0, :balance, '0', :bookingDate, :createdDate, :zone)`,
          {
            replacements: {
              hostId,
              code: String(ledgerKey(b)),
              description,
              amount: dollars(body.amount_cents),
              balance: dollars(balance),
              bookingDate: isRealDate(b.booking_date) ? b.booking_date : siteNow(),
              createdDate: utcNow(),
              zone: String(b.booking_time_zone || "").trim() || null,
            },
            transaction,
          },
        );
        const rowIdNew = insertIdOf(inserted);

        /* On the booking's own timeline, for the host only - the guest was not involved. */
        await sequelize.query(
          `INSERT INTO dtm_booking_logs (booking_id, user_id, actor_role, action, summary, changes, metadata, createdAt)
           VALUES (:bookingId, :userId, 'system', 'HOST_CREDITED', :summary, NULL, :metadata, :createdAt)`,
          {
            replacements: {
              bookingId: Number(b.id),
              userId: hostId,
              summary: `$${dollars(body.amount_cents)} credited to the host by ${adminName}, with no refund to the guest.`.slice(0, 500),
              metadata: JSON.stringify({ by: "admin", admin_id: actor.id, admin_name: adminName, row_id: rowIdNew, amount: dollars(body.amount_cents), description, note: body.note || "" }),
              createdAt: utcNow(),
            },
            transaction,
          },
        );

        return ok(`$${dollars(body.amount_cents)} credited to the host. Nothing was refunded to the guest and nothing was sent.`, "host_credited", {
          row_id: rowIdNew,
          code: String(b.booking_id || "").trim(),
          host_id: hostId,
          amount_cents: body.amount_cents,
          balance_cents: balance,
          description,
        });
      });
    } catch (error) {
      throw error;
    }
  });

  if (result.status === "1") {
    await log.writeActivity({
      user: actor.user,
      logType: "Host Credited For Booking",
      description: `${adminName} credited $${dollars(result.data.amount_cents)} to host ${result.data.host_id} for booking #${result.data.code}, with no refund to the guest (row ${result.data.row_id}).`,
      newData: {
        booking: result.data.code,
        host: result.data.host_id,
        amount: dollars(result.data.amount_cents),
        balance: dollars(result.data.balance_cents),
        description: result.data.description,
        row_id: result.data.row_id,
        note: body.note || "",
      },
    });
  }
  return result;
};

module.exports = { preview, credit, DESCRIPTIONS, DESCRIPTION_MAX, completionDescription };
