const Joi = require('joi');
const { listQuerySchema } = require('../../helpers/pagination.helper');
const { day } = require('../dashboard/dashboard.validator');
const { SORTS, STATES } = require('./dogs.queries');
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
// The new system's words (sniff-node validator.js): "Maximum N characters allowed for <field>", "<Field> cannot contain the < or > characters".
const freeText = (label, max) => Joi.string().trim().max(max).pattern(/^[^<>]*$/).custom(storableText).allow('', null)
  .messages({ 'string.max': `Maximum ${max} characters allowed for ${label.toLowerCase()}`, 'string.pattern.base': `${label} cannot contain the < or > characters`, ...STORABLE_MESSAGES });
const WEIGHT_MESSAGES = { 'number.base': 'Please enter a valid weight.', 'number.integer': 'Weight must be entered in whole kilograms.', 'number.min': 'Weight cannot be negative.' };
const SIZE_MESSAGES = { 'any.required': 'Please select the size of your dog.', 'number.base': 'Please select the size of your dog.', 'number.min': 'Please select the size of your dog.', 'number.max': 'Please select the size of your dog.' };
const traits = Joi.array().items(freeText('Each item', 100)).max(30).messages({ 'array.max': 'Choose up to 30 items.' });
const list = listQuerySchema(Object.keys(SORTS)).keys({
  owner_id: id,
  state: Joi.string().valid(...STATES).messages({ 'any.only': 'Choose a valid status.' }),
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
  name: Joi.string().trim().max(200).pattern(/^[^<>]*$/).custom(storableName).required().messages({ 'string.max': 'Maximum 200 characters allowed for dog name', 'string.pattern.base': 'Dog name cannot contain the < or > characters', 'string.empty': 'Please enter the dog name.', 'any.required': 'Please enter the dog name.', ...STORABLE_MESSAGES }),
  breed: freeText('Breed', 50),
  description: freeText('Description', 5000),
  birthdate: day('Birthdate').allow(null, ''), vaccinationdate: day('Vaccination due date').allow(null, ''),
  gender: gender.allow(null, ''),
  size: Joi.number().integer().min(1).max(5).allow(null),
  weight: Joi.number().integer().min(0).max(2147483647).allow(null).messages({ ...WEIGHT_MESSAGES, 'number.max': 'Please enter a valid weight.' }),
  desexed: Joi.boolean().strict(), socialisation: Joi.number().integer().valid(0, 1).allow(null),
  energylevel: freeText('Energy level', 20), training_level: freeText('Training level', 20),
  behaviourtraits: traits, favouriteactivities: traits,
  // Status and suspension on the edit form (owner, 3 Dec 2026), as in myAdmin's dog edit.
  active: Joi.boolean().strict().messages({ 'boolean.base': 'Choose active or inactive.' }),
  suspended: Joi.boolean().strict().messages({ 'boolean.base': 'Choose suspended or not suspended.' }),
}).min(1);
const create = Joi.object({
  owner_id: id.required().messages({ 'any.required': 'Select the dog owner.' }),
  name: Joi.string().trim().min(1).max(15).pattern(/^[^<>]*$/).custom(storableName).required().messages({ 'string.empty': 'Please enter the dog name.', 'any.required': 'Please enter the dog name.', 'string.max': 'Maximum 15 characters allowed for dog name', 'string.pattern.base': 'Dog name cannot contain the < or > characters', ...STORABLE_MESSAGES }),
  birthdate: day('Birthdate').required().messages({ 'any.required': "Please select the dog's birthdate.", 'string.empty': "Please select the dog's birthdate." }),
  gender: gender.required().messages({ 'any.only': 'Please select male or female.', 'any.required': "Please select the dog's gender.", 'string.empty': "Please select the dog's gender." }),
  vaccinationdate: day('Vaccination due date').required().messages({ 'any.required': 'Please select the vaccination due date.', 'string.empty': 'Please select the vaccination due date.' }),
  size: Joi.number().integer().min(1).max(5).required().messages(SIZE_MESSAGES),
  breed: freeText('Breed', 22), description: freeText('Description', 2000),
  weight: Joi.number().integer().min(0).max(200).allow(null).messages({ ...WEIGHT_MESSAGES, 'number.max': 'Weight cannot exceed 200 kg.' }),
  desexed: Joi.boolean().strict(), socialisation: Joi.number().integer().valid(0, 1).allow(null),
  energylevel: freeText('Energy level', 20), training_level: freeText('Training level', 20),
  behaviourtraits: traits, favouriteactivities: traits,
});
module.exports = { list, history: Joi.object({ page: Joi.number().integer().min(1).max(1000000).default(1), per_page: Joi.number().integer().valid(10, 25, 50, 100).default(25) }), idParam: Joi.object({ id: id.required() }), edit, create,
  remove: Joi.object({ confirm: Joi.string().valid('DELETE').required().messages({ 'any.only': 'Type DELETE to confirm.', 'any.required': 'Type DELETE to confirm.' }) }),
  status: Joi.object({ active: Joi.boolean().strict().required().messages({ 'boolean.base': 'Choose active or inactive.', 'any.required': 'Choose active or inactive.' }) }) };
