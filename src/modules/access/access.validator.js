const Joi = require("joi");
const { newPasswordRule } = require("../../helpers/password-policy.helper");
const { PERMISSIONS } = require("../../config/permissions");
const { listQuerySchema, searchField } = require("../../helpers/pagination.helper");
const { ADMIN_SORTS } = require("./access.helper");
const { verificationFields } = require("../../services/account-provisioning.service");
const { nameRule } = require("../customers/customers.edit");

const id = Joi.number().integer().min(1).max(2147483647).required().messages({
  "number.base": "That id is not valid.",
  "number.integer": "That id is not valid.",
  "number.min": "That id is not valid.",
  "number.max": "That id is not valid.",
  "any.required": "An id is required.",
});

const roleName = Joi.string()
  .trim()
  .min(2)
  .max(100)
  .pattern(/^[A-Za-z0-9 &'’().,/-]+$/)
  .messages({
    "string.empty": "Please enter a role name.",
    "any.required": "Please enter a role name.",
    "string.min": "The role name needs at least 2 characters.",
    "string.max": "The role name can be 100 characters at most.",
    "string.pattern.base": "The role name can use letters, numbers, spaces and & ' ( ) . , / - only.",
  });

const permissions = Joi.array()
  .items(
    Joi.string()
      .valid(...PERMISSIONS)
      .messages({ "any.only": "One of the permissions is not recognised." }),
  )
  .unique()
  .max(PERMISSIONS.length)
  .messages({ "array.unique": "A permission is listed twice." });

const flag = (label) =>
  Joi.string()
    .valid("0", "1")
    .messages({ "any.only": `${label} must be "0" or "1".` });

module.exports = {
  idParam: Joi.object({ id }),
  listRoles: Joi.object({ search: searchField }),
  createRole: Joi.object({ name: roleName.required(), permissions: permissions.default([]) }),
  updateRole: Joi.object({ name: roleName, permissions, full_access: Joi.boolean() })
    .or("name", "permissions", "full_access")
    .messages({ "object.missing": "Nothing to change." }),
  listAdmins: listQuerySchema(ADMIN_SORTS).keys({
    role_id: Joi.number().integer().min(1).messages({ "number.base": "Role must be a number." }),
    active: flag("Active"),
    two_fa: flag("Email code"),
  }),
  updateAdmin: Joi.object({
    roll_id: Joi.number().integer().min(1).messages({ "number.base": "Choose one of the admin roles." }),
    active: flag("Active"),
    is_2fa_enable: flag("Email code"),
  })
    .or("roll_id", "active", "is_2fa_enable")
    .messages({ "object.missing": "Nothing to change." }),
  grantAdmin: Joi.object({
    user_id: id.messages({ "any.required": "Enter the account id." }),
    roll_id: Joi.number().integer().min(1).required().messages({ "any.required": "Choose a role.", "number.base": "Choose a role." }),
  }),
  candidates: Joi.object({ search: Joi.string().trim().min(2).max(100).pattern(/^[^<>]+$/).required()
    .messages({ '*': 'Type at least 2 characters to search.', 'string.max': 'Search text is too long (100 characters at most).', 'string.pattern.base': 'The search cannot contain < or >.' }), page: Joi.number().integer().min(1).max(10000) }),
  verification: Joi.object({ email: verificationFields.email }),
  createAdmin: Joi.object({
    ...verificationFields,
    firstname: nameRule("First name", true),
    lastname: nameRule("Surname", true),
    roll_id: id.messages({ "*": "Choose an admin role." }),
    password: newPasswordRule({ personal: (form) => [form.firstname, form.lastname, form.email] }),
  }),
};
