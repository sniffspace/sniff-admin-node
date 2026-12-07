const express = require('express');
const Joi = require('joi');
const { requireAdmin } = require('../../middlewares/auth.middleware');
const { validate } = require('../../middlewares/validate.middleware');
const response = require('../../helpers/response.helper');
const { conversions } = require('./time-conversions.helper');

const knownZones = new Set(Intl.supportedValuesOf('timeZone').concat('UTC'));
const zone = Joi.string().max(80).custom((value, helpers) => {
  if (knownZones.has(value)) return value;
  try {
    return new Intl.DateTimeFormat('en-AU', { timeZone: value }).resolvedOptions().timeZone;
  } catch {
    return helpers.message('Choose a recognised time zone.');
  }
});
const query = Joi.object({
  instant: Joi.string().max(35).isoDate().required(),
  computer_zone: zone.required(),
  space_zone: zone,
});

/**
 * GET /api/time-conversions returns an authenticated, display-ready list of clocks for an instant.
 * @param {object} req - The signed-in operator's validated clock query.
 * @param {object} res - The admin API response.
 * @returns {object} A standard success envelope containing the ordered clock rows.
 */
function getConversions(req, res) {
  return response.success(res, 'Time conversion', 'time_conversion', conversions(req.validQuery));
}

const router = express.Router();
router.get('/', requireAdmin, validate(query, 'query'), getConversions);
module.exports = router;
