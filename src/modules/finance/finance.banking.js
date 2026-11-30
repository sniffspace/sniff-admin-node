// Read-only booking money trace. These are source facts, not posted journals.
const { queries } = require('../bookings/bookings.queries');
const { ledgerKey } = require('../bookings/bookings.helper');
const { spaceTime } = require('../../helpers/space-time.helper');
const gateway = require('../../services/gateway.service');
const { cents, fail, ok, isoOf } = require('./finance.helper');

const movement = (row, booking) => ({
  id: Number(row.id),
  person_id: Number(row.userid) || null,
  type: row.type === 'd' ? 'debit' : 'credit',
  description: String(row.description || ''),
  amount_cents: cents(row.amount),
  balance_after_cents: cents(row.balance),
  paid: row.is_paid === undefined ? null : String(row.is_paid) === '1',
  occurred_at: isoOf(row.created_date),
  occurred_space_time: spaceTime(row.created_date, booking),
  source: row.is_paid === undefined ? 'dtm_dog_transaction' : 'dtm_transaction',
});

async function bookingTrace(id, checkProvider = false) {
  const booking = await queries.one(id);
  if (!booking || Number(booking.is_deleted)) return fail(404, 'booking_not_found', 'That booking could not be found.');

  const key = ledgerKey(booking);
  const [walletRows, hostRows] = await Promise.all([queries.wallet(key), queries.hostLedger(key, booking.booking_id, booking.space_owner_id, booking.id)]);
  let provider = { status: 'not_checked', reason: 'Choose Check provider to request available payment and fee evidence.' };
  if (checkProvider) {
    try {
      const evidence = await gateway.feeForBooking(Number(id));
      provider = evidence.ok
        ? { status: 'fee_found', provider: evidence.provider, reference: evidence.reference, source: evidence.source, fee_cents: evidence.fee_cents, gross_cents: evidence.gross_cents, currency: null, note: 'A fee lookup is not proof of a complete capture, payout or bank receipt.' }
        : { status: 'unavailable', provider: evidence.provider || null, reason: evidence.reason || 'Provider evidence is unavailable.' };
    } catch {
      provider = { status: 'unavailable', reason: 'Provider evidence is unavailable right now.' };
    }
  }

  const data = {
    booking: {
      id: Number(booking.id), code: String(booking.booking_id || booking.id), guest_id: Number(booking.user_id) || null,
      host_id: Number(booking.space_owner_id) || null, status: String(booking.booking_status || ''),
      payment_method: String(booking.payment_method ?? ''),
      stored_total_cents: cents(booking.total_price), discount_cents: cents(booking.discountamout),
      service_fee_cents: cents(booking.service_fee), stored_commission_cents: cents(booking.sniffspace_fee),
      stored_wallet_paid_cents: cents(booking.paid_from_wallet), stored_other_paid_cents: cents(booking.paid_from_other),
      currency: null, source: 'dtm_booking',
    },
    wallet_rows: walletRows.map((row) => movement(row, booking)),
    host_rows: hostRows.map((row) => movement(row, booking)),
    provider,
    bank: { status: 'unverified', reason: 'No approved bank statement is linked to this booking.' },
    journal: { status: 'unavailable', reason: 'No immutable double-entry journal exists in the approved schema.' },
  };
  return ok('Booking money trace', 'banking_booking_trace', data);
}

module.exports = { bookingTrace };
