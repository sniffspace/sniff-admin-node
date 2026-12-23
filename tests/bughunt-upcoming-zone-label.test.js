const { test } = require('node:test');
const assert = require('node:assert/strict');
const { offsetLabel } = require('../src/helpers/space-time.helper');

test('a timezone given only as minutes is named with its own sign', () => {
  assert.deepEqual([600, 570, 0, -300, -210].map(offsetLabel), ['UTC+10:00', 'UTC+09:30', 'UTC+00:00', 'UTC-05:00', 'UTC-03:30']);
});
