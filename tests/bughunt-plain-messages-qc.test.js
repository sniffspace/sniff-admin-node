// What a refused request says is read by an admin, so it never names a field the way the code does.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const coupons = require('../src/modules/coupons/coupons.validator');
const access = require('../src/modules/access/access.validator');
const chat = require('../src/modules/chat/chat.validator');

const COUPON = {
  coupon: 'SAVE', discount_liability: 1, coupen_type: 1, discount: 5, start_date: '2027-01-01', end_date: '2027-02-01',
  no_of_coupen_use: 1, no_of_coupen_use_user: 1, allUser: 1, allSpace: 1, users: [], spaces: [], status: 1,
};
const refusal = (schema, value) => schema.validate(value).error?.details[0].message;

test('a refused coupon says what to correct in plain words', () => {
  assert.equal(refusal(coupons.create, COUPON), undefined);
  for (const [change, message] of [
    [{ discount: 5.555 }, 'Enter the coupon value with no more than 2 decimal places.'],
    [{ discount: 0 }, 'Enter a coupon value greater than 0.'],
    [{ discount: null }, 'Enter a coupon value greater than 0.'],
    [{ discount: 100000 }, 'The coupon value cannot be more than 99,999.99.'],
    [{ no_of_coupen_use: -1 }, 'Enter the total uses as a whole number, 0 or more.'],
    [{ no_of_coupen_use_user: null }, 'Enter the uses per customer as a whole number, 0 or more.'],
    [{ allUser: 0, users: Array.from({ length: 501 }, (_, i) => i + 1) }, 'Choose up to 500 customers.'],
    [{ allSpace: 0, spaces: [4, 4] }, 'A space is chosen twice.'],
  ]) assert.equal(refusal(coupons.create, { ...COUPON, ...change }), message);
  assert.equal(refusal(coupons.create, { ...COUPON, discount: 5.55 }), undefined);
  assert.equal(refusal(coupons.create, { ...COUPON, discount: 99999.99 }), undefined);
});

test('no refusal in these modules quotes a field name or a pattern', () => {
  const missing = Object.keys(COUPON).map((key) => [coupons.create, Object.fromEntries(Object.entries(COUPON).filter(([name]) => name !== key))]);
  for (const [schema, value] of [
    ...missing, [coupons.options, { ids: 'x' }], [coupons.remove, { confirm: 'x' }], [access.candidates, {}], [access.candidates, { search: 'a' }],
    [access.candidates, { search: 'a<b' }], [chat.options, { search: 'a<b' }], [chat.options, { ids: 'x' }], [chat.messages, { search: 'a<b' }],
  ]) {
    const message = refusal(schema, value);
    assert.ok(message, `refused: ${JSON.stringify(value)}`);
    assert.doesNotMatch(message, /"|_|\/\^/, message);
  }
});
