const Joi = require("joi");
const { PERMISSION_SET } = require("../../config/permissions");

const role = Joi.object({ id: Joi.number().integer().min(1).max(2147483647).required() });
const switchState = Joi.object({ enabled: Joi.boolean().strict().required() });
const column = Joi.string().max(64).pattern(/^[A-Za-z][A-Za-z0-9_]*$/);
const hidden = Joi.array().items(column).unique().max(100).allow(null).custom((fields, helpers) =>
  JSON.stringify(fields).length <= 1000 ? fields : helpers.error("array.max", { limit: 1000 })
).messages({ "array.max": "Choose fewer columns to hide in this view." });
const list = Joi.string().max(100).pattern(/^[a-z][a-z0-9_]*\.(?:view|list):[a-z][a-z0-9_.-]*$/)
  .custom((key, helpers) => PERMISSION_SET.has(key.split(":")[0]) ? key : helpers.error("any.invalid"));
const preference = Joi.object({ list: list.required(), hidden: hidden.required() });

module.exports = { role, preference, switchState, list, hidden };
