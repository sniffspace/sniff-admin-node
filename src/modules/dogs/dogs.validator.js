const Joi = require('joi');
const { listQuerySchema } = require('../../helpers/pagination.helper');
const { day } = require('../dashboard/dashboard.validator');
const { SORTS } = require('./dogs.queries');
const { hasAstral } = require('../spaces/spaces.edit.validator');

/* BUG-2827 - the app's own storability rule for a dog: dtm_dogs.name is a latin1 column, so a
   character outside Latin-1 (emoji, curly quotes, non-Latin letters) cannot be saved in it;
   breed and description are utf8mb3, so emoji (4-byte) cannot be saved there. The app refuses
   both before the write (latin1TextValidator / utf8mb3TextValidator); so does the admin. */
const EMOJI = 'Please remove emoji and special symbols - they cannot be saved yet.';
const NOT_LATIN1 = 'Please use standard letters - some accented characters cannot be saved yet.';
const storableName = (value, helpers) => {
  if (hasAstral(value)) return helpers.error('any.emojiNotSupported');
  if ([...String(value)].some((ch) => ch.codePointAt(0) > 0xff)) return helpers.error('any.characterNotSupported');
  return value;
};
const storableText = (value, helpers) => (hasAstral(value) ? helpers.error('any.emojiNotSupported') : value);
const STORABLE_MESSAGES = { 'any.emojiNotSupported': EMOJI, 'any.characterNotSupported': NOT_LATIN1 };
const gender = Joi.string().trim().lowercase().valid('male', 'female').messages({ 'any.only': 'Choose male or female.' });

const id = Joi.number().integer().min(1).max(2147483647).messages({ 'number.base': 'Enter a valid ID.', 'number.min': 'Enter a valid ID.' });
const freeText = (label, max) => Joi.string().trim().max(max).pattern(/^[^<>]*$/).custom(storableText).allow('', null)
  .messages({ 'string.max': `${label} can be up to ${max} characters.`, 'string.pattern.base': `${label} cannot contain < or >.`, ...STORABLE_MESSAGES });
const traits = Joi.array().items(freeText('Each item', 100)).max(30).messages({ 'array.max': 'Choose up to 30 items.' });
const list = listQuerySchema(Object.keys(SORTS)).keys({
  owner_id: id,
  gender,
  size: Joi.number().integer().min(1).max(5).messages({ 'number.min': 'Size must be from 1 to 5.', 'number.max': 'Size must be from 1 to 5.' }),
  breed: Joi.string().trim().min(1).max(50).pattern(/^[^<>]*$/).messages({ 'string.max': 'Breed can be up to 50 characters.', 'string.pattern.base': 'Breed cannot contain < or >.' }),
  status: Joi.string().valid('active', 'inactive', 'draft', 'published').messages({ 'any.only': 'Choose a valid dog status.' }),
  suspended: Joi.string().valid('0', '1', 'invalid').messages({ 'any.only': 'Choose a valid suspension status.' }),
  vaccination: Joi.string().valid('current', 'expired', 'missing').messages({ 'any.only': 'Choose a valid vaccination status.' }),
  created_from: day('Created from'), created_to: day('Created to'),
  due_from: day('Vaccination due from'), due_to: day('Vaccination due to'),
}).custom((v, helpers) => {
  if (v.created_from && v.created_to && v.created_from > v.created_to) return helpers.message('Created from must be on or before Created to.');
  if (v.due_from && v.due_to && v.due_from > v.due_to) return helpers.message('Vaccination due from must be on or before Vaccination due to.');
  return v;
});
const edit = Joi.object({
  name: Joi.string().trim().max(200).pattern(/^[^<>]*$/).custom(storableName).required().messages({ 'string.max': 'Dog name can be up to 200 characters.', 'string.pattern.base': 'Dog name cannot contain < or >.', 'string.empty': 'Please enter the dog name.', 'any.required': 'Please enter the dog name.', ...STORABLE_MESSAGES }),
  breed: freeText('Breed', 50),
  description: freeText('Description', 5000),
  birthdate: day('Birthdate').allow(null, ''), vaccinationdate: day('Vaccination due date').allow(null, ''),
  gender: gender.allow(null, ''),
  size: Joi.number().integer().min(1).max(5).allow(null),
  weight: Joi.number().integer().min(0).max(2147483647).allow(null),
  desexed: Joi.boolean().strict(), socialisation: Joi.number().integer().valid(0, 1).allow(null),
  energylevel: freeText('Energy level', 20), training_level: freeText('Training level', 20),
  behaviourtraits: traits, favouriteactivities: traits,
}).min(1);
const create = Joi.object({
  owner_id: id.required(), name: Joi.string().trim().min(1).max(15).custom(storableName).required().messages({ 'string.empty': 'Please enter the dog name.', 'any.required': 'Please enter the dog name.', 'string.max': 'Dog name can be up to 15 characters.', ...STORABLE_MESSAGES }),
  birthdate: day('Birthdate').required(), gender: gender.required().messages({ 'any.only': 'Choose male or female.', 'any.required': 'Choose male or female.' }),
  vaccinationdate: day('Vaccination due date').required(), size: Joi.number().integer().min(1).max(5).required(),
  breed: freeText('Breed', 22), description: freeText('Description', 2000),
  weight: Joi.number().integer().min(0).max(200).allow(null), desexed: Joi.boolean().strict(), socialisation: Joi.number().integer().valid(0, 1).allow(null),
  energylevel: freeText('Energy level', 20), training_level: freeText('Training level', 20),
  behaviourtraits: traits, favouriteactivities: traits,
});
module.exports = { list, idParam: Joi.object({ id: id.required() }), edit, create,
  remove: Joi.object({ confirm: Joi.string().valid('DELETE').required().messages({ 'any.only': 'Type DELETE to confirm.', 'any.required': 'Type DELETE to confirm.' }) }),
  status: Joi.object({ active: Joi.boolean().strict().required().messages({ 'boolean.base': 'Choose active or inactive.', 'any.required': 'Choose active or inactive.' }) }) };
