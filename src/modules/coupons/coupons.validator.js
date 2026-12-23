const Joi = require('joi');
const { listQuerySchema, searchField } = require('../../helpers/pagination.helper');
const { day } = require('../dashboard/dashboard.validator');
const id = Joi.number().integer().min(1).max(2147483647);
/* Every refusal below is read by an admin, so none of them names a field the way the code does. */
const chosen = (one, many) => Joi.array().items(id).unique().max(500).required()
  .messages({ '*': `Choose the ${many} from the list.`, 'array.max': `Choose up to 500 ${many}.`, 'array.unique': `A ${one} is chosen twice.` });
const pick = (what, ...values) => Joi.number().integer().valid(...values).required().messages({ '*': `Choose ${what}.` });
const uses = (what) => Joi.number().integer().min(0).max(2147483647).required().messages({ '*': `Enter the ${what} as a whole number, 0 or more.` });
const coupon = Joi.string().trim().min(1).max(50).pattern(/^[^<>]*$/).required().messages({ 'string.empty': 'Please enter a coupon code.', 'any.required': 'Please enter a coupon code.', 'string.max': 'Coupon code cannot be longer than 50 characters.', 'string.pattern.base': 'Coupon code cannot contain < or >.' });
const form = Joi.object({
  coupon,
  discount_liability: pick('who pays for the discount', 1, 2),
  coupen_type: pick('a coupon type', 1, 2),
  discount: Joi.number().strict().precision(2).greater(0).max(99999.99).required()
    .messages({ '*': 'Enter a coupon value greater than 0.', 'number.precision': 'Enter the coupon value with no more than 2 decimal places.', 'number.max': 'The coupon value cannot be more than 99,999.99.', 'number.unsafe': 'The coupon value cannot be more than 99,999.99.' }),
  start_date: day('Start date').required(), end_date: day('End date').required(),
  no_of_coupen_use: uses('total uses'),
  no_of_coupen_use_user: uses('uses per customer'),
  allUser: pick('all customers or selected customers', 0, 1), allSpace: pick('all spaces or selected spaces', 0, 1),
  users: chosen('customer', 'customers'), spaces: chosen('space', 'spaces'), status: pick('whether the coupon is active', 0, 1),
}).custom((value, helpers) => {
  if (value.end_date < value.start_date) return helpers.message('End date must be on or after the start date.');
  if (value.coupen_type === 2 && value.discount > 100) return helpers.message('Percentage cannot be greater than 100.');
  if (value.allUser === 0 && value.users.length === 0) return helpers.message('Select at least one customer.');
  if (value.allSpace === 0 && value.spaces.length === 0) return helpers.message('Select at least one space.');
  return value;
});
module.exports = {
  options: Joi.object({ search: searchField, page: Joi.number().integer().min(1).max(100000).default(1), ids: Joi.string().trim().pattern(/^\d+(,\d+)*$/).max(5500).messages({ '*': 'Choose from the list.' }) }),
  list: listQuerySchema(['id', 'coupon', 'coupen_type', 'discount', 'start_date', 'end_date', 'no_of_coupen_use', 'totalused', 'status']).keys({
    status: Joi.string().valid('active', 'inactive', 'upcoming', 'expired', 'exhausted'),
    liability: Joi.number().integer().valid(1, 2), kind: Joi.number().integer().valid(1, 2),
    start_from: day('Start date'), start_to: day('End date'),
  }),
  id: Joi.object({ id: id.required() }), create: form, edit: form,
  status: Joi.object({ active: Joi.boolean().required() }),
  remove: Joi.object({ confirm: Joi.string().valid('DELETE').required().messages({ '*': 'Type DELETE to confirm.' }) }),
};
