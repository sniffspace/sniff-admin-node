const { test } = require('node:test');
require('./_setup');
const assert = require('node:assert/strict');
const alertValidator = require('../src/modules/space-alerts/space-alerts.validator');

/* A text rule that refuses a value must say so in plain words under its own field, never in Joi's raw wording
   (the other admin forms - coupons, gift cards, media, dogs - already do). */
const valid = { user_id: 42, alert_name: 'Near home', alert_address: '2000', postcode_distance: 40,
  postcode: '2000', suburb: 'Sydney', state: 'NSW', latitude: -33.8688, longitude: 151.2093 };
const messageFor = (change) => alertValidator.create.validate({ ...valid, ...change }).error?.details[0].message;

test('angle brackets in the alert name or address are refused in plain words', () => {
  assert.equal(messageFor({ alert_name: 'Near <b>home' }), 'Alert name cannot contain < or >.');
  assert.equal(messageFor({ alert_address: '2000>' }), 'The suburb or postcode cannot contain < or >.');
});

test('a too long alert name or address is refused in plain words', () => {
  assert.equal(messageFor({ alert_name: 'a'.repeat(256) }), 'Alert name can be up to 255 characters.');
  assert.equal(messageFor({ alert_address: '2'.repeat(501) }), 'The suburb or postcode can be up to 500 characters.');
});

test('the messages already written keep their words', () => {
  assert.equal(messageFor({ alert_name: 'ab' }), 'Alert name must have at least 3 characters.');
  assert.equal(messageFor({ alert_address: '' }), 'Please enter a suburb or postcode.');
});
