// The last stop for every thrown error. Answers in the envelope, with a status
// the error asked for when it is a real HTTP status, else 500 - and never the
// stack or the driver's text, which stay in the server log.
const response = require("../helpers/response.helper");

const BAD_JSON = "The request body is not valid JSON.";
const TOO_LARGE = "The request is too large.";

// eslint-disable-next-line no-unused-vars
module.exports = (err, req, res, next) => {
  // body-parser's own failures carry a `type`.
  if (err && err.type === "entity.parse.failed") return response.error(res, BAD_JSON, 400, "bad_json");
  if (err && err.type === "entity.too.large") return response.error(res, TOO_LARGE, 413, "payload_too_large");

  const status = Number(err && (err.status || err.statusCode));
  const isClientStatus = Number.isInteger(status) && status >= 400 && status <= 499;

  if (isClientStatus) {
    return response.error(res, err.message || "The request could not be completed.", status, err.type || "request_error");
  }

  console.error(`[admin-api] ${req.method} ${req.originalUrl} -> 500: ${err && err.message}`);
  if (err && err.stack && process.env.NODE_ENV !== "production") console.error(err.stack);
  return response.error(res, response.GENERIC_ERROR_MESSAGE, 500, "system_error");
};
