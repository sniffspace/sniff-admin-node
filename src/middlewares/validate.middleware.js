// Joi in front of every route: the FIRST problem is answered in the envelope
// with HTTP 400, the field named in `data.field` so the form can show it
// inline. Unknown keys are refused (an admin form sends exactly its fields).
const response = require("../helpers/response.helper");

/**
 * Builds the name the validation library gives a field when its rule chose none.
 *
 * @param {Array<string|number>} path - Where the field sits in what was sent.
 * @returns {string} The library's default label, such as "tags[1]" or "fields.title".
 */
function defaultLabel(path) {
  let label = "";
  for (const part of path) {
    if (typeof part === "string") label += (label ? "." : "") + part;
    else if (typeof part === "number") label += `[${part}]`;
  }
  return label;
}

/**
 * Says a field's name in everyday words: the label its rule chose, otherwise its key without the
 * technical ending (amount_cents -> amount, user_id -> user, alert_address -> alert address).
 *
 * @param {object} detail - One refusal from the validation library.
 * @returns {string} The name to use in a sentence.
 */
function nameOf(detail) {
  const path = detail.path || [];
  const key = [...path].reverse().find((part) => typeof part === "string") || "";
  const label = detail.context && detail.context.label;
  if (typeof label === "string" && label && label !== defaultLabel(path) && label !== key && label !== "value" && !/["_[\]]/.test(label)) return label;
  const words = key.replace(/_(cents|id)$/i, "").replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[^A-Za-z0-9]+/g, " ").trim().toLowerCase();
  return words || "value";
}

/**
 * Puts one refusal into plain words. A rule that brought its own message keeps it; only the
 * validation library's own wording (it always starts with the quoted field name) is replaced, so no
 * screen is ever shown a line such as: "reason" is not allowed to be empty (owner, 23 Dec 2026).
 *
 * @param {object} detail - One refusal from the validation library (message, type, path, context).
 * @returns {string} The message to show the admin.
 */
function plainWords(detail) {
  const message = String((detail && detail.message) || "");
  if (!/^"/.test(message)) return message || "Please check the form.";
  const what = nameOf(detail);
  const context = detail.context || {};
  const limit = typeof context.limit === "number" ? context.limit.toLocaleString("en-AU") : String(context.limit ?? "");
  const many = context.limit === 1 ? "" : "s";
  switch (detail.type) {
    case "any.required":
    case "string.empty":
      return `Please enter the ${what}.`;
    case "string.min":
      return `The ${what} must be at least ${limit} character${many}.`;
    case "string.max":
      return `The ${what} cannot be longer than ${limit} character${many}.`;
    case "string.length":
      return `The ${what} must be exactly ${limit} character${many}.`;
    case "number.integer":
      return `The ${what} must be a whole number.`;
    case "number.min":
      return `The ${what} must be at least ${limit}.`;
    case "number.max":
      return `The ${what} cannot be more than ${limit}.`;
    case "number.greater":
      return `The ${what} must be more than ${limit}.`;
    case "number.less":
      return `The ${what} must be less than ${limit}.`;
    case "number.positive":
      return `The ${what} must be more than 0.`;
    case "number.negative":
      return `The ${what} must be less than 0.`;
    case "number.precision":
      return `The ${what} can have no more than ${limit} decimal place${many}.`;
    case "any.only":
    case "any.invalid":
      return `Please choose one of the listed options for the ${what}.`;
    case "array.min":
      return `The ${what} needs at least ${limit} item${many}.`;
    case "array.max":
      return `The ${what} can have no more than ${limit} item${many}.`;
    case "array.length":
      return `The ${what} must have exactly ${limit} item${many}.`;
    case "array.unique":
      return `The ${what} list has the same item twice.`;
    case "object.unknown":
    case "any.unknown":
      /* No form sends a field it does not have, so this one is read by a developer: it keeps the exact key. */
      return `The ${[...(detail.path || [])].reverse().find((part) => typeof part === "string") || what} field is not accepted here.`;
    case "object.min":
      return "Please fill in at least one field.";
    default:
      return (detail.path || []).length ? `Please enter a valid value for the ${what}.` : "Please check the form.";
  }
}

const validate = (schema, source = "body") => (req, res, next) => {
  const { error, value } = schema.validate(req[source] ?? {}, { abortEarly: true, stripUnknown: false, convert: true });
  if (error) {
    const detail = error.details && error.details[0];
    const field = detail && detail.path ? detail.path.join(".") : undefined;
    return response.error(res, detail ? plainWords(detail) : "Please check the form.", 400, "validation", field ? { field } : null);
  }
  req[{ query: "validQuery", params: "validParams" }[source] || "validBody"] = value;
  return next();
};

module.exports = { validate, plainWords };
