const Joi = require('joi');
const { listQuerySchema } = require('../../helpers/pagination.helper');
const { day } = require('../dashboard/dashboard.validator');
const { SORTABLE } = require('./gift-cards.helper');

const safe = (label, max) => Joi.string().trim().max(max).pattern(/^[^<>]*$/).messages({
  'string.empty': `Please enter ${label}.`, 'any.required': `Please enter ${label}.`,
  'string.max': `${label} can be up to ${max} characters.`, 'string.pattern.base': `${label} cannot contain < or >.`,
});
const editFields = {
  from_first_name: safe('the sender’s first name', 50).required(), from_last_name: safe('the sender’s surname', 50).required(),
  from_email: safe('the sender’s email', 254).email().required(),
  from_number: Joi.string().trim().length(10).pattern(/^04\d{8}$/).required().messages({
    'string.empty': 'Please enter the sender’s mobile number.', 'any.required': 'Please enter the sender’s mobile number.',
    'string.length': 'Enter a 10-digit Australian mobile number.', 'string.pattern.base': 'Enter a valid Australian mobile number.',
  }),
  to_first_name: safe('the recipient’s first name', 50).required(), to_last_name: safe('the recipient’s surname', 50).required(),
  to_email: safe('the recipient’s email', 254).email().required(),
  occasion: safe('the occasion', 50).allow('').default(''), message: safe('the message', 500).allow('').default(''),
};
module.exports = {
  list: listQuerySchema(SORTABLE).keys({ status: Joi.string().valid('available', 'partly_used', 'used', 'expired', 'scheduled'), created_from: day('Start date'), created_to: day('End date') }),
  detail: Joi.object({ history_page: Joi.number().integer().min(1).max(100000).default(1) }),
  id: Joi.object({ id: Joi.number().integer().min(1).max(2147483647).required() }),
  create: Joi.object({ ...editFields, price: Joi.number().strict().precision(2).min(0.01).max(99999.99).required(), payment_reference: safe('the payment reference', 194).required(), scheduled_date: day('Delivery date').allow(null) }),
  edit: Joi.object({
    ...Object.fromEntries(Object.entries(editFields).map(([key, schema]) => [key, schema.optional()])),
    occasion: safe('the occasion', 50).allow(''), message: safe('the message', 500).allow(''),
    scheduled_date: day('Delivery date').allow(null), expire_date: day('Expiry date'),
  }).min(1),
  remove: Joi.object({ confirm: Joi.string().valid('DELETE').required(), refund_reference: safe('the void or refund reference', 194).required(), reason: safe('the reason', 500).required() }),
};
