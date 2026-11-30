// Joi in front of every route: the FIRST problem is answered in the envelope
// with HTTP 400, the field named in `data.field` so the form can show it
// inline. Unknown keys are refused (an admin form sends exactly its fields).
const response = require("../helpers/response.helper");

const validate = (schema, source = "body") => (req, res, next) => {
  const { error, value } = schema.validate(req[source] ?? {}, { abortEarly: true, stripUnknown: false, convert: true });
  if (error) {
    const detail = error.details && error.details[0];
    const field = detail && detail.path ? detail.path.join(".") : undefined;
    return response.error(res, detail ? detail.message : "Please check the form.", 400, "validation", field ? { field } : null);
  }
  req[{ query: "validQuery", params: "validParams" }[source] || "validBody"] = value;
  return next();
};

module.exports = { validate };
