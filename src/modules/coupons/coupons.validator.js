const Joi = require('joi');
const { listQuerySchema, searchField } = require('../../helpers/pagination.helper');
const { day } = require('../dashboard/dashboard.validator');
const id = Joi.number().integer().min(1).max(2147483647);
const ids = Joi.array().items(id).unique().max(500).required();
const coupon = Joi.string().trim().min(1).max(50).pattern(/^[^<>]*$/).required().messages({ 'string.empty': 'Please enter a coupon code.', 'any.required': 'Please enter a coupon code.', 'string.max': 'Coupon code cannot be longer than 50 characters.', 'string.pattern.base': 'Coupon code cannot contain < or >.' });
const form = Joi.object({
  coupon,
  discount_liability: Joi.number().integer().valid(1, 2).required(),
  coupen_type: Joi.number().integer().valid(1, 2).required(),
  discount: Joi.number().strict().precision(2).greater(0).max(99999.99).required(),
  start_date: day('Start date').required(), end_date: day('End date').required(),
  no_of_coupen_use: Joi.number().integer().min(0).max(2147483647).required(),
  no_of_coupen_use_user: Joi.number().integer().min(0).max(2147483647).required(),
  allUser: Joi.number().integer().valid(0, 1).required(), allSpace: Joi.number().integer().valid(0, 1).required(),
  users: ids, spaces: ids, status: Joi.number().integer().valid(0, 1).required(),
}).custom((value, helpers) => {
  if (value.end_date < value.start_date) return helpers.message('End date must be on or after the start date.');
  if (value.coupen_type === 2 && value.discount > 100) return helpers.message('Percentage cannot be greater than 100.');
  if (value.allUser === 0 && value.users.length === 0) return helpers.message('Select at least one customer.');
  if (value.allSpace === 0 && value.spaces.length === 0) return helpers.message('Select at least one space.');
  return value;
});
module.exports = {
  options: Joi.object({ search: searchField, page: Joi.number().integer().min(1).max(100000).default(1), ids: Joi.string().trim().pattern(/^\d+(,\d+)*$/).max(5500) }),
  list: listQuerySchema(['id', 'coupon', 'coupen_type', 'discount', 'start_date', 'end_date', 'no_of_coupen_use', 'totalused', 'status']).keys({
    status: Joi.string().valid('active', 'inactive', 'upcoming', 'expired', 'exhausted'),
    liability: Joi.number().integer().valid(1, 2), kind: Joi.number().integer().valid(1, 2),
    start_from: day('Start date'), start_to: day('End date'),
  }),
  id: Joi.object({ id: id.required() }), create: form, edit: form,
  status: Joi.object({ active: Joi.boolean().required() }),
  remove: Joi.object({ confirm: Joi.string().valid('DELETE').required() }),
};
