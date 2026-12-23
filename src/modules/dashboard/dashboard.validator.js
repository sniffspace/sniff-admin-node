const Joi = require("joi");
const { PERIODS, STATE_CODES, MAX_CUSTOM_DAYS, daysBetween, addDays } = require("./dashboard.helper");

/* A REAL calendar day: JS would roll "2026-02-31" over to 3 March, so the parts are checked. */
const isRealDay = (value) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value && Number(m[1]) >= 2015 && Number(m[1]) <= 2100;
};
const day = (label) =>
  Joi.string()
    .trim()
    .custom((value, helpers) => (isRealDay(value) ? value : helpers.error("any.invalid")))
    .messages({ "any.invalid": `${label} must be a real date (YYYY-MM-DD).`, "string.empty": `Choose a ${label.toLowerCase()}.`, "string.base": `Choose a ${label.toLowerCase()}.`, "any.required": `Choose a ${label.toLowerCase()}.` });

const state = Joi.string()
  .trim()
  .uppercase()
  .valid(...STATE_CODES)
  .messages({ "any.only": `State must be one of ${STATE_CODES.join(", ")}.` });

const refresh = Joi.string().valid("0", "1").messages({ "any.only": "Refresh must be 0 or 1." });

const summary = Joi.object({
    period: Joi.string()
      .valid(...PERIODS)
      .default("this_month")
      .messages({ "any.only": `Period must be one of ${PERIODS.join(", ")}.` }),
    from: day("Start date"),
    to: day("End date"),
    state,
    refresh,
  })
    .custom((value, helpers) => {
      if (value.period !== "custom") {
        if (value.from || value.to) return helpers.message("Start and end dates are only used with a custom period.");
        return value;
      }
      if (!value.from || !value.to) return helpers.message("Choose both a start date and an end date.");
      if (value.from > value.to) return helpers.message("The start date must be on or before the end date.");
      if (daysBetween(value.from, addDays(value.to, 1)) > MAX_CUSTOM_DAYS) return helpers.message("Choose a period of 3 years or less.");
      return value;
    });

const overview = Joi.string().valid('0', '1').messages({ 'any.only': 'Overview must be 0 or 1.' });
const report = summary.keys({ overview });
const annualIncome = Joi.object({
  year: Joi.number().integer().min(2015).max(2100).messages({
    'number.base': 'Year must be a number.', 'number.min': 'Choose a year from 2015.', 'number.max': 'Choose a year up to 2100.',
  }),
  state,
  refresh,
  overview,
});
const income = Joi.alternatives().conditional(Joi.object({ period: Joi.exist() }).unknown(), { then: report, otherwise: annualIncome });

const { listQuerySchema } = require('../../helpers/pagination.helper');
const mapRecords = summary.concat(listQuerySchema()).keys({
  sort: Joi.forbidden(), order: Joi.forbidden(),
  layer: Joi.string().valid('spaces'),
  pin: Joi.number().integer().positive().max(2147483647),
  unlocated: Joi.string().valid('1'),
}).oxor('pin', 'unlocated');

module.exports = { day, isRealDay, summary, report, income, mapRecords };
