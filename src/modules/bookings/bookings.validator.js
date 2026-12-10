const Joi = require("joi");
const { listQuerySchema } = require("../../helpers/pagination.helper");
const { day } = require("../dashboard/dashboard.validator");
const { STATE_CODES } = require("../dashboard/dashboard.helper");
const { SORTS, STATUS_CODES, PAYMENT_CODES } = require("./bookings.queries");

const STATUSES = Object.keys(STATUS_CODES);
const PAYMENTS = Object.keys(PAYMENT_CODES);
const CANCELLERS = ["guest", "host", "admin", "unknown"];

const many = (label, values) =>
  Joi.array()
    .items(Joi.string().valid(...values).messages({ "any.only": `${label} must be one of ${values.join(", ")}.` }))
    .single()
    .unique();
const oneOf = (label, values) => Joi.string().valid(...values).messages({ "any.only": `${label} must be one of ${values.join(", ")}.` });
const personId = (label) =>
  Joi.number().integer().min(1).max(2147483647).messages({ "number.base": `That ${label} id is not valid.`, "number.integer": `That ${label} id is not valid.`, "number.min": `That ${label} id is not valid.`, "number.max": `That ${label} id is not valid.` });
const amount = (label) =>
  Joi.number().min(0).max(100000).messages({ "number.base": `${label} must be a number.`, "number.min": `${label} cannot be below 0.`, "number.max": `${label} cannot be above 100000.` });

const list = listQuerySchema(Object.keys(SORTS))
  .keys({
    status: many("Status", STATUSES),
    state: Joi.string().uppercase().valid(...STATE_CODES),
    date_from: day("Visit from"),
    date_to: day("Visit to"),
    booked_from: day("Booked from"),
    booked_to: day("Booked to"),
    space_id: personId("space"),
    guest_id: personId("guest"),
    host_id: personId("host"),
    cancelled_by: many("Cancelled by", CANCELLERS),
    payment: many("Paid by", PAYMENTS),
    total_min: amount("Minimum price"),
    total_max: amount("Maximum price"),
    discount: oneOf("Discount", ["any", "none", "coupon", "gift", "gift_check"]),
    wallet: oneOf("Wallet", ["0", "1"]),
    link: oneOf("Invited friends", ["invited_friends", "friend", "none"]),
    review: oneOf("Reviews", ["guest_given", "guest_missing", "host_given", "host_missing"]),
  })
  .custom((v, helpers) => {
    if (v.date_from && v.date_to && v.date_from > v.date_to) return helpers.message("“Visit from” must be on or before “Visit to”.");
    if (v.booked_from && v.booked_to && v.booked_from > v.booked_to) return helpers.message("“Booked from” must be on or before “Booked to”.");
    if (v.total_min !== undefined && v.total_max !== undefined && v.total_min > v.total_max) return helpers.message("The minimum price must not be above the maximum price.");
    return v;
  });

const id = Joi.number()
  .integer()
  .min(1)
  .max(2147483647)
  .required()
  .messages({ "number.base": "That booking id is not valid.", "number.integer": "That booking id is not valid.", "number.min": "That booking id is not valid.", "number.max": "That booking id is not valid.", "any.required": "The booking id is missing." });

/* The site's free-text rule: anything except < and > (sniff-node SAFE_TEXT_PATTERN). */
const freeText = (label, max) =>
  Joi.string()
    .trim()
    .max(max)
    .pattern(/^[^<>]*$/)
    .messages({ "string.max": `${label} can be up to ${max} characters.`, "string.pattern.base": `${label} can't contain < or >.`, "string.base": `${label} must be text.`, "string.empty": `Please enter ${label.toLowerCase()}.`, "any.required": `Please enter ${label.toLowerCase()}.` });
const side = Joi.string().valid("guest", "host").required().messages({ "any.only": "Choose whether you are cancelling for the guest or for the host.", "any.required": "Choose whether you are cancelling for the guest or for the host.", "string.base": "Choose whether you are cancelling for the guest or for the host." });
const MAX_CENTS = 10000000; // $100,000 - far above any booking
const centsField = (label) =>
  Joi.number().integer().min(0).max(MAX_CENTS).messages({ "number.base": `${label} must be a whole number of cents.`, "number.integer": `${label} must be a whole number of cents.`, "number.min": `${label} cannot be below $0.00.`, "number.max": `${label} is too large.` });

const cancellationQuery = Joi.object({ side });
const cancelBody = Joi.object({
  side,
  /* dtm_booking.cancel_reason is varchar(255). */
  reason: freeText("A reason", 255).min(1).required().messages({ "string.min": "Please enter a reason." }),
  /* Per booking row id: the refund in cents when the admin changes the rule's amount. */
  refunds: Joi.object().pattern(/^\d{1,10}$/, centsField("The refund")).default({}).messages({ "object.unknown": "Refunds are given per booking id." }),
  host_change: Joi.boolean().default(true).messages({ "boolean.base": "The host change must be true or false." }),
  fingerprint: Joi.string().hex().length(32).required().messages({ "any.required": "Open the cancellation again before confirming.", "string.length": "Open the cancellation again before confirming.", "string.hex": "Open the cancellation again before confirming." }),
  /* Sent by a popup opened before 26 Nov 2026 (the typed CANCEL, "Tell the guest and the host" and its message):
     accepted so an open tab still works, then dropped. Nothing is sent to the guest or the host any more. */
  confirm: Joi.any().strip(),
  notify: Joi.any().strip(),
  message: Joi.any().strip(),
});

const refundSent = Joi.object({
  method: Joi.string().valid("bank", "card", "paypal", "credit").required().messages({ "any.only": "Choose how the money was sent.", "any.required": "Choose how the money was sent." }),
  amount_cents: centsField("The amount sent").min(1).required().messages({ "number.min": "The amount sent must be at least $0.01.", "any.required": "Enter the amount sent." }),
  /* A bank / card / PayPal payment has a reference to find it by; a Sniffspace credit does not need one. */
  reference: Joi.when("method", {
    is: "credit",
    then: freeText("The payment reference", 50).allow("").default(""),
    otherwise: freeText("The payment reference", 50)
      .required()
      .messages({ "string.empty": "Enter the payment reference (the bank, card or PayPal reference), so the payment can be found again.", "any.required": "Enter the payment reference (the bank, card or PayPal reference), so the payment can be found again." }),
  }),
  note: freeText("The note", 500).allow("").default(""),
});
/* Record the money for an ALREADY cancelled booking: per booking row id, what the guest gets
   and what the host is charged or credited, each as a credit or a debit in the ledger's own
   language (owner, 27 Nov 2026). Either side may be left out. */
const ledgerSide = Joi.object({
  last_row_id: Joi.number().integer().min(0).max(Number.MAX_SAFE_INTEGER),
  amount_cents: centsField("The amount").min(1).required().messages({ "number.min": "The amount must be at least $0.01.", "any.required": "Enter the amount." }),
  direction: Joi.string().valid("c", "d").required().messages({ "any.only": "Choose whether it is a credit or a debit.", "any.required": "Choose whether it is a credit or a debit." }),
  description: freeText("The description", 255).min(1).required().messages({ "string.min": "Please say what this entry is for.", "any.required": "Please say what this entry is for." }),
});
const refundBookingBody = Joi.object({
  reason: freeText("A reason", 255).min(1).required().messages({ "string.min": "Please enter a reason." }),
  entries: Joi.object()
    .pattern(/^\d{1,10}$/, Joi.object({
      guest: ledgerSide,
      host: ledgerSide,
      /* A gift card's share goes back onto the card (never into the wallet): an amount only, always a put-back. */
      gift_card: Joi.object({ amount_cents: centsField("The gift card amount").min(1).required().messages({ "number.min": "The amount must be at least $0.01.", "any.required": "Enter the amount." }) }),
    }).min(1).messages({ "object.min": "Enter the guest's side, the host's side or the gift card." }))
    .min(1)
    .required()
    .messages({ "object.min": "Enter what the guest gets back, what the host is charged or what goes back onto the gift card.", "any.required": "Enter what the guest gets back, what the host is charged or what goes back onto the gift card." }),
});

/* New financial instructions confirm the amounts returned by the cancellation preview. */
const cancelOnlyBody = Joi.object({
  side,
  settlement_mode: Joi.string().valid("none", "guest_credit", "host_debit_guest_credit"),
  settlement_quote: Joi.when("settlement_mode", {
    is: Joi.string().valid("guest_credit", "host_debit_guest_credit").required(),
    then: Joi.string().hex().length(64).required(),
    otherwise: Joi.forbidden(),
  }),
  automatic_credit: Joi.when("settlement_mode", { is: Joi.exist(), then: Joi.forbidden(), otherwise: Joi.boolean().strict().default(false) }),
  /* dtm_booking.cancel_reason is varchar(255). */
  reason: freeText("A reason", 255).min(1).required().messages({ "string.min": "Please enter a reason." }),
});

/* Credit the host with no refund to the guest (docs/ADMIN-MONEY-ACTIONS-CONCEPT.md, shape 1).
   The description may be one of live's wordings or the admin's own, and may run to several
   lines; dtm_transaction.description is varchar(255). last_row_id is the host's newest
   earnings row as the admin saw it, so a payout in between is caught. */
const hostCreditBody = Joi.object({
  amount_cents: centsField("The credit").min(1).required().messages({ "number.min": "The credit must be at least $0.01.", "any.required": "Enter the amount to credit." }),
  description: freeText("The description", 255).min(1).required().messages({ "string.min": "Please say what this credit is for.", "any.required": "Please say what this credit is for." }),
  last_row_id: Joi.number().integer().min(0).required().messages({ "any.required": "Open the credit again before confirming.", "number.base": "Open the credit again before confirming." }),
  note: freeText("The note", 500).allow("").default(""),
});

const refundClose = Joi.object({
  reason: freeText("A reason", 255).min(1).required().messages({ "string.min": "Please enter a reason." }),
});

/* CHANGE-2826 - the booking calendar: a month of counts, then one day's bookings. */
const calendarScope = {
  status: many("Status", STATUSES),
  state: Joi.string().trim().uppercase().valid(...STATE_CODES).messages({ "any.only": `State must be one of ${STATE_CODES.join(", ")}.` }),
};
const calendarMonth = Joi.object({
  ...calendarScope,
  date_from: day("Visit from"), date_to: day("Visit to"),
  month: Joi.string()
    .trim()
    .allow("current")
    .pattern(/^(19|20)\d\d-(0[1-9]|1[0-2])$/)
    .required()
    .messages({ "string.pattern.base": "Month must look like 2026-11.", "any.required": "Choose a month.", "string.empty": "Choose a month." }),
}).custom((v, h) => v.date_from && v.date_to && v.date_from > v.date_to ? h.message("Visit from must be on or before Visit to.") : v);
const calendarDay = Joi.object({ ...calendarScope, date: day("Day").required().messages({ "any.required": "Choose a day." }) });

const historyQuery = Joi.object({ scope: Joi.string().valid("legacy", "sections", "activity", "status", "reschedule"), details: Joi.number().valid(1), cursor: Joi.string().max(700).pattern(/^[A-Za-z0-9_-]+$/) });
const detailQuery = Joi.object({ history: Joi.string().valid("paged") });

/* The guest booking list: paging, the three sorts and one search box. */
const guests = listQuerySchema(["total_bookings", "firstname", "joined"]);

module.exports = {
  guests,
  creditParams: Joi.object({ id, side: Joi.string().valid("guest", "host").required(), rowId: Joi.number().integer().positive().required() }),
  creditDebit: Joi.object({ amount_cents: centsField("The amount").min(1).required(), expected_remaining_cents: Joi.number().integer().min(0).required(),
    expected_balance_cents: Joi.number().integer().required(), reason: freeText("The ledger description", 255).min(1).required() }),
  messagesQuery: Joi.object({ before_id: Joi.number().integer().min(1).max(Number.MAX_SAFE_INTEGER) }), historyQuery, detailQuery, list, exportQuery: list, idParam: Joi.object({ id }), cancellationQuery, cancelBody, cancelOnlyBody, refundBookingBody, hostCreditBody, refundSent, refundClose, calendarMonth, calendarDay, STATUSES, PAYMENTS, CANCELLERS };
