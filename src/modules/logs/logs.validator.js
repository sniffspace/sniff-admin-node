// What the site log screen may ask for. Only these keys are accepted; anything
// else is refused by the validate middleware before a query is built.
const Joi = require("joi");
const { listQuerySchema } = require("../../helpers/pagination.helper");

const id = Joi.number().integer().min(1).max(2147483647);
const day = Joi.string()
  .trim()
  .pattern(/^\d{4}-\d{2}-\d{2}$/)
  .custom((value, helpers) => {
    const parsed = new Date(value + "T00:00:00Z");
    return value >= "1000-01-01" && Number.isFinite(parsed.getTime()) && parsed.toISOString().startsWith(value + "T")
      ? value : helpers.error("date.base");
  }).messages({ "date.base": "Choose a valid calendar day." })
  .messages({ "string.pattern.base": "A date must be written as YYYY-MM-DD." });
const text = (max) => Joi.string().trim().max(max).pattern(/^[^<>]*$/).messages({
  "string.pattern.base": "Angle brackets are not allowed here.",
  "string.max": `This can be at most ${max} characters.`,
});

/* from and to are Sydney days, because the log's own clock is Sydney. */
const range = {
  from: day,
  to: day,
};

const orderedRange = (schema) =>
  schema
    .custom((value, helpers) => (value.from && value.to && value.from > value.to ? helpers.error("any.invalid") : value))
    .messages({ "any.invalid": "The from date must be on or before the to date." });

const cursor = Joi.string().max(6144).pattern(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/).messages({ "string.pattern.base": "Open the first page to restart this search." });

const list = orderedRange(
    listQuerySchema(["created_date", "id"]).keys({
      ...range,
      page: Joi.number().integer().min(1).max(2147483647),
      user_id: id,
      log_id: id,
      job_id: id,
      log_type: text(120),
      user_type: text(255),
      search: text(120),
      after: cursor,
    }),
);
module.exports = {
  list,
  export: list.keys({ snapshot: cursor }).oxor("after", "snapshot"),
  detail: Joi.object({ part: Joi.number().integer().min(1).max(65536).default(1) }),
  id: Joi.object({ id: id.required() }),
  types: orderedRange(Joi.object({ ...range, user_id: id })),
};
