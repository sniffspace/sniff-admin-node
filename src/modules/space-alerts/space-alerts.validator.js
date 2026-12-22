const Joi = require('joi');
const { listQuerySchema } = require('../../helpers/pagination.helper');
const id = Joi.number().integer().min(1).max(2147483647);
const day = Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/);
/**
 * A short free-text rule with plain-words messages under its own field.
 *
 * @param {number} max - The most characters allowed.
 * @param {string} label - What the field is called in the message.
 * @returns {Joi.StringSchema} The rule.
 */
const text = (max, label) => Joi.string().trim().max(max).pattern(/^[^<>]*$/).messages({
  'string.max': `${label} can be up to ${max} characters.`, 'string.pattern.base': `${label} cannot contain < or >.`,
});
const location = Joi.object({
  alert_name: text(255, 'Alert name').min(3).required().messages({ 'any.required': 'Please enter a name for the alert.', 'string.empty': 'Please enter a name for the alert.', 'string.min': 'Alert name must have at least 3 characters.' }),
  alert_address: text(500, 'The suburb or postcode').required().messages({ 'any.required': 'Please enter a suburb or postcode.', 'string.empty': 'Please enter a suburb or postcode.' }),
  postcode_distance: Joi.alternatives().try(Joi.number().integer().min(1).max(999), Joi.string().pattern(/^[1-9]\d{0,2}(?:\.0+)?$/)).required().messages({ 'any.required': 'Please select a distance.', 'alternatives.match': 'Choose a whole number of kilometres from 1 to 999.' }),
  postcode: Joi.string().trim().pattern(/^\d{4}$/).allow('').default(''),
  suburb: text(100, 'The suburb').allow('').default(''),
  state: text(100, 'The state').allow('').default(''),
  latitude: Joi.number().min(-90).max(90).allow(null).default(null),
  longitude: Joi.number().min(-180).max(180).allow(null).default(null),
});
module.exports = {
  list: listQuerySchema(['id', 'alert_name', 'alert_postcode', 'suburb', 'state', 'postcode_distance', 'created_date', 'owner_name']).keys({
    owner_id: id, state: text(100, 'The state'), postcode: Joi.string().trim().pattern(/^\d{4}$/),
    distance_min: Joi.number().integer().min(1).max(999), distance_max: Joi.number().integer().min(1).max(999),
    created_from: day, created_to: day,
  }),
  id: Joi.object({ id: id.required() }),
  create: location.keys({ user_id: id.required() }),
  edit: location,
  remove: Joi.object({ confirm: Joi.string().valid('DELETE').required() }),
};
