const Joi = require("joi");
const { listQuerySchema, searchField } = require("../../helpers/pagination.helper");
const { day } = require("../dashboard/dashboard.validator");
const { SORTS: PAYOUT_SORTS } = require("./finance.payouts");
const { SORTS: LEDGER_SORTS, KINDS } = require("./finance.ledger");
const { GUEST_SORTS, MOVEMENT_SORTS, BALANCES, TRANSFERS } = require("./finance.sniffbank");

const MAX_ID = 2147483647;
const idOf = (label) =>
  Joi.number()
    .integer()
    .min(1)
    .max(MAX_ID)
    .messages({ "number.base": `That ${label} id is not valid.`, "number.integer": `That ${label} id is not valid.`, "number.min": `That ${label} id is not valid.`, "number.max": `That ${label} id is not valid.`, "any.required": `The ${label} id is missing.` });

const month = Joi.number().integer().min(1).max(12).required().messages({ "number.base": "Choose a month (1 to 12).", "number.integer": "Choose a month (1 to 12).", "number.min": "Choose a month (1 to 12).", "number.max": "Choose a month (1 to 12).", "any.required": "Choose a month." });
const year = Joi.number().integer().min(2020).max(2100).required().messages({ "number.base": "Choose a year.", "number.integer": "Choose a year.", "number.min": "Choose a year from 2020.", "number.max": "Choose a year up to 2100.", "any.required": "Choose a year." });

/* The site's free-text rule: anything except < and > (sniff-node SAFE_TEXT_PATTERN). */
const freeText = (label, max) =>
  Joi.string()
    .trim()
    .max(max)
    .pattern(/^[^<>]*$/)
    .messages({ "string.max": `${label} can be up to ${max} characters.`, "string.pattern.base": `${label} can't contain < or >.`, "string.base": `${label} must be text.`, "string.empty": `Please enter ${label.toLowerCase()}.`, "any.required": `Please enter ${label.toLowerCase()}.` });
const fingerprint = Joi.string().hex().length(32).required().messages({ "any.required": "Open the host's month again before marking it as paid.", "string.length": "Open the host's month again before marking it as paid.", "string.hex": "Open the host's month again before marking it as paid." });
const transferred = Joi.boolean().valid(true).required().messages({ "any.only": "Tick the box to confirm the money has been transferred.", "any.required": "Tick the box to confirm the money has been transferred.", "boolean.base": "Tick the box to confirm the money has been transferred." });
/* $1,000.00 at most in one hand-made entry - far above any wallet on live (largest $518). */
const MAX_ENTRY_CENTS = 100000;
const centsOf = (label, max) =>
  Joi.number()
    .integer()
    .min(1)
    .max(max)
    .required()
    .messages({ "number.base": `${label} must be a whole number of cents.`, "number.integer": `${label} must be a whole number of cents.`, "number.min": `${label} must be at least $0.01.`, "number.max": `${label} can be up to $${(max / 100).toFixed(2)}.`, "any.required": `Enter ${label.toLowerCase()}.` });
const lastRowId = Joi.number().integer().min(0).max(MAX_ID).required().messages({ "any.required": "Open the wallet again before saving.", "number.base": "Open the wallet again before saving.", "number.integer": "Open the wallet again before saving.", "number.min": "Open the wallet again before saving." });

const range = (from, to, label) => (v, helpers) => (v[from] && v[to] && v[from] > v[to] ? helpers.message(`“${label} from” must be on or before “${label} to”.`) : v);

/* ---------------- host payouts ---------------- */

const payoutsList = listQuerySchema(Object.keys(PAYOUT_SORTS)).keys({ month, year, state: Joi.string().valid("to_pay", "paid").messages({ "any.only": "State must be to_pay or paid." }) });
const payoutsExport = Joi.object({ month, year, state: Joi.string().valid("to_pay", "paid").messages({ "any.only": "State must be to_pay or paid." }), search: searchField });
const hostParam = Joi.object({ hostId: idOf("host").required() });
const monthQuery = Joi.object({ month, year });
const markPaid = Joi.object({
  month,
  year,
  fingerprint,
  transferred,
  /* The bank transfer's own reference, for the team's record (activity log); optional, as on the old page. */
  reference: freeText("The transfer reference", 50).allow("").default(""),
  note: freeText("The note", 500).allow("").default(""),
});
const markPaidMany = Joi.object({
  month,
  year,
  transferred,
  hosts: Joi.array()
    .items(Joi.object({ id: idOf("host").required(), fingerprint }))
    .min(1)
    .max(50)
    .unique((a, b) => a.id === b.id)
    .required()
    .messages({ "array.min": "Choose at least one host.", "array.max": "Mark up to 50 hosts at a time.", "array.unique": "A host is chosen twice.", "any.required": "Choose at least one host." }),
  reference: freeText("The transfer reference", 50).allow("").default(""),
  note: freeText("The note", 500).allow("").default(""),
});

/* ---------------- host transactions ---------------- */

const transactionFilters = {
  host_id: idOf("host"),
  type: Joi.string().valid("credit", "debit").messages({ "any.only": "Type must be credit or debit." }),
  paid: Joi.string().valid("yes", "no").messages({ "any.only": "Paid must be yes or no." }),
  kind: Joi.string().valid(...Object.keys(KINDS)).messages({ "any.only": `Kind must be one of ${Object.keys(KINDS).join(", ")}.` }),
  created_from: day("Date from"),
  created_to: day("Date to"),
  booking_from: day("Visit from"),
  booking_to: day("Visit to"),
};
const transactionsList = listQuerySchema(Object.keys(LEDGER_SORTS))
  .keys(transactionFilters)
  .custom(range("created_from", "created_to", "Date"))
  .custom(range("booking_from", "booking_to", "Visit"));

/* ---------------- SniffBank ---------------- */

const guestsList = listQuerySchema(Object.keys(GUEST_SORTS)).keys({ balance: Joi.string().valid(...Object.keys(BALANCES)).messages({ "any.only": `Balance must be one of ${Object.keys(BALANCES).join(", ")}.` }) });
const movementsList = listQuerySchema(Object.keys(MOVEMENT_SORTS))
  .keys({ guest_id: idOf("customer"), type: Joi.string().valid("credit", "debit").messages({ "any.only": "Type must be credit or debit." }), created_from: day("Date from"), created_to: day("Date to") })
  .custom(range("created_from", "created_to", "Date"));
const guestTransactionsList = movementsList.keys({ view: Joi.string().valid("guest").strip() });
const guestParam = Joi.object({ userId: idOf("customer").required() });
const bankingBookingParam = Joi.object({ bookingId: idOf("booking").required() });
const bankingBookingQuery = Joi.object({ check_provider: Joi.boolean().default(false).messages({ 'boolean.base': 'Choose whether to check the provider.' }) });
const guestQuery = listQuerySchema(["id"]);
const credit = Joi.object({
  kind: Joi.string().valid("sniffspace", "booking").required().messages({ "any.only": "Choose what the credit is for.", "any.required": "Choose what the credit is for." }),
  booking_id: Joi.when("kind", { is: "booking", then: idOf("booking").required().messages({ "any.required": "Choose the cancelled booking the credit is for." }), otherwise: Joi.forbidden().messages({ "any.unknown": "A booking is only named for a booking cancellation credit." }) }),
  amount_cents: centsOf("The amount", MAX_ENTRY_CENTS),
  note: freeText("A note", 500).min(1).required().messages({ "string.min": "Please enter a note: why this credit is given (kept in the activity log, not shown to the guest)." }),
  last_row_id: lastRowId,
});
const transfer = Joi.object({
  method: Joi.string().valid(...Object.keys(TRANSFERS)).required().messages({ "any.only": "Choose how the money was sent.", "any.required": "Choose how the money was sent." }),
  amount_cents: centsOf("The amount", MAX_ENTRY_CENTS),
  /* provider: what Stripe / PayPal charged on the booking's payment (its share); manual: typed from the provider's statement; none. */
  fee_mode: Joi.string().valid("provider", "manual", "none").default("none").messages({ "any.only": "Choose how the gateway fee is worked out." }),
  fee_cents: Joi.when("fee_mode", {
    is: "manual",
    then: Joi.number().integer().min(1).max(MAX_ENTRY_CENTS).required().messages({ "number.base": "Enter the fee in cents.", "number.integer": "Enter the fee in whole cents.", "number.min": "The fee must be at least $0.01 - or choose no fee.", "number.max": "The fee is too large.", "any.required": "Enter the fee from the provider's statement." }),
    otherwise: Joi.forbidden().messages({ "any.unknown": "A fee amount is only entered by hand when the fee is entered by hand." }),
  }),
  booking_id: Joi.when("fee_mode", { is: "provider", then: idOf("booking").required().messages({ "any.required": "Choose the booking whose payment the fee comes from." }), otherwise: idOf("booking") }),
  reference: freeText("The payment reference", 50).min(1).required().messages({ "string.min": "Enter the payment reference (the bank, card or PayPal reference), so the payment can be found again." }),
  note: Joi.when("fee_mode", {
    is: "manual",
    then: freeText("A note", 500)
      .min(1)
      .required()
      .messages({
        "string.min": "Say where the fee comes from (e.g. the provider's statement line) - kept in the activity log.",
        "string.empty": "Say where the fee comes from (e.g. the provider's statement line) - kept in the activity log.",
        "any.required": "Say where the fee comes from (e.g. the provider's statement line) - kept in the activity log.",
      }),
    otherwise: freeText("The note", 500).allow("").default(""),
  }),
  last_row_id: lastRowId,
});
const feeQuery = Joi.object({ booking_id: idOf("booking").required(), amount_cents: Joi.number().integer().min(0).max(MAX_ENTRY_CENTS).default(0).messages({ "number.base": "The amount must be a whole number of cents." }) });
const guestsExport = Joi.object({ balance: Joi.string().valid(...Object.keys(BALANCES)), search: searchField });

const correction = Joi.object({
  mode: Joi.string().valid("edit","reverse").required(),
  reason: freeText("The reason",255).min(1).required(),
  amount_cents: Joi.when("mode",{is:"edit",then:centsOf("The amount",MAX_ENTRY_CENTS),otherwise:Joi.forbidden()}),
  description: Joi.when("mode",{is:"edit",then:freeText("The description",255).min(1).required(),otherwise:Joi.forbidden()}),
});
const ssBankQuery = Joi.object({}).unknown(false);
const ssBankStop = Joi.object({ job_id: Joi.string().guid({ version: ["uuidv4"] }).required() }).unknown(false);
module.exports = { ssBankStop, ssBankQuery, correction, transactionId:Joi.object({id:idOf("transaction").required()}), payoutsList, payoutsExport, hostParam, monthQuery, markPaid, markPaidMany, transactionsList, transactionsExport: transactionsList, guestsList, movementsList, guestTransactionsList, guestParam, guestQuery, bankingBookingParam, bankingBookingQuery, credit, transfer, feeQuery, guestsExport, MAX_ENTRY_CENTS };
