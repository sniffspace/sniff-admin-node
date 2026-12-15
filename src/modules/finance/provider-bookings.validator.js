const Joi = require("joi");
const { listQuerySchema } = require("../../helpers/pagination.helper");
const { day } = require("../dashboard/dashboard.validator");
const { SORTS, BOOKING_STATES, MONEY_FILTERS } = require("./provider-bookings.queries");

const limits = {};
for (const key of Object.keys(MONEY_FILTERS)) {
  for (const suffix of ["min", "max"]) {
    limits[key + "_" + suffix] = Joi.string().max(11).pattern(/^\d{1,8}(?:\.\d{1,2})?$/)
      .messages({ "string.pattern.base": "Enter a dollar amount from 0 to 99,999,999.99 with up to two decimal places." });
  }
}
const query = listQuerySchema(Object.keys(SORTS)).keys({
  search: Joi.string().trim().max(100).allow("").pattern(/^#?\s*[A-Za-z0-9]{1,10}$/).messages({
    "string.pattern.base": "Enter a booking reference or booking ID of up to 10 letters or digits.",
    "string.max": "Search text is too long (100 characters at most).",
  }),
  ...limits,
  amounts: Joi.string().valid("1"),
  period: Joi.string().valid("1"),
  provider: Joi.string().lowercase().valid("stripe", "paypal").messages({ "any.only": "Choose Stripe or PayPal." }),
  booking_state: Joi.string().lowercase().valid(...Object.keys(BOOKING_STATES)).messages({
    "any.only": "Choose a valid booking status.",
  }),
  sync_status: Joi.string().lowercase().valid("pending", "synced", "retry", "review", "skipped").messages({
    "any.only": "Choose a valid sync status.",
  }),
  date_from: day("Start date"),
  date_to: day("End date"),
}).custom((value, helpers) => {
  if (value.date_from && value.date_to && value.date_from > value.date_to) {
    return helpers.message("The start date must be on or before the end date.");
  }
  for (const key of Object.keys(MONEY_FILTERS)) {
    if (Number(value[key + "_min"]) > Number(value[key + "_max"])) {
      return helpers.message("The minimum amount must be less than or equal to the maximum.");
    }
  }
  return value;
});

module.exports = { query };
