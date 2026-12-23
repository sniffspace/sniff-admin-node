const Joi = require('joi');
const { listQuerySchema, searchField } = require('../../helpers/pagination.helper');

const id = Joi.number().integer().min(1).max(2147483647);
const day = Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).custom((value, helpers) => {
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value ? helpers.error('date.base') : value;
}).messages({ 'date.base': 'Choose a real calendar date.' });
const sorts = ['id', 'last_activity', 'started_at', 'guest_name', 'host_name', 'message_count', 'space_name'];

module.exports = {
  sorts,
  list: listQuerySchema(sorts).keys({
    guest_id: id, host_id: id, booking_id: id, space_id: id,
    status: Joi.string().valid('0', '1'), archived: Joi.string().valid('yes', 'no'),
    activity_from: day, activity_to: day, include_space_time: Joi.boolean(),
  }),
  options: Joi.object({ search: searchField.pattern(/^[^<>]*$/).messages({ 'string.pattern.base': 'The search cannot contain < or >.', 'string.max': 'Search text is too long (100 characters at most).' }), page: Joi.number().integer().min(1).max(100000).default(1), ids: Joi.string().trim().pattern(/^\d+(,\d+)*$/).max(5500).messages({ '*': 'Choose from the list.' }) }),
  export: Joi.object({ from: day, to: day }).custom((value, helpers) => value.from && value.to && value.from > value.to
    ? helpers.message('The end date must be on or after the start date.') : value),
  id: Joi.object({ id: id.required() }),
  messages: Joi.object({ page: Joi.number().integer().min(1).max(100000), per_page: Joi.number().integer().valid(25, 50, 100),
    include_space_time: Joi.boolean(), before_id: id, limit: Joi.number().integer().valid(25, 50, 100),
    search: searchField.pattern(/^[^<>]*$/).messages({ 'string.pattern.base': 'The search cannot contain < or >.', 'string.max': 'Search text is too long (100 characters at most).' }) }),
  messageId: Joi.object({ id: id.required(), messageId: id.required() }),
  edit: Joi.object({ text: Joi.string().trim().min(1).max(2000).pattern(/^[^<>]*$/).required()
    .messages({ 'string.empty': 'Enter a message.', 'string.max': 'Messages can be up to 2000 characters.', 'string.pattern.base': 'Messages cannot contain < or >.' }) }),
  remove: Joi.object({ confirm: Joi.string().valid('DELETE').required() }),
};
