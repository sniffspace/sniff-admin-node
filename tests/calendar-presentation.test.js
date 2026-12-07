const { test } = require('node:test');
const assert = require('node:assert/strict');
const { blockPage, monthGrid, weekSummary } = require('../src/modules/spaces/calendar/calendar.presentation');

const today = '2026-12-01';
const blocks = Array.from({ length: 26 }, (_, index) => ({
  index, from_old_site: index === 0, entry: { specialdate: '2026-12-' + String(index + 1).padStart(2, '0'), mark_as_close: 1 },
}));
test('blocks are filtered before paging, with correct forward and backward links and stable IDs', () => {
  const first = blockPage(blocks, today, { page: 1, per_page: 10 });
  const next = blockPage(blocks, today, { page: 2, per_page: 10 });
  assert.equal(first.pagination.summary, 'Showing 1–10 of 26');
  assert.equal(next.pagination.summary, 'Showing 11–20 of 26');
  assert.equal(next.rows[0].index, 10);
  assert.equal(first.pagination.next_page, 2);
  assert.equal(next.pagination.previous_page, 1);
  assert.deepEqual(blockPage(blocks, today, { kind: 'old_site' }).rows.map(x => x.index), [0]);
  const preview = blockPage(blocks, today, { from: today, to: today }, { added: [{ specialdate: today }], removed_indexes: [0] });
  assert.equal(preview.total, 1);
  assert.equal(preview.rows[0].added, true);
  assert.equal(blocks.length, 26);
});
test('month and week displays preserve overnight opening hours, repeat dates and booking counts', () => {
  const w = weekSummary({ start_time: { Tuesday: ['10:00 PM'] }, end_time: { Tuesday: ['2:00 AM'] } });
  assert.equal(w.hours, '4');
  assert.equal(w.open_days, 1);
  const grid = monthGrid('2026-12', { today, first_available_date: null, working_hours: { start_time: { Tuesday: ['10:00 PM'] } }, blocks: [{ entry: { specialdate: today, allday: '2', start_time: '10:00 PM', end_time: '11:00 PM' } }] }, [{ date: '2026-12-08', upcoming: 2, completed: 1, cancelled: 1 }]);
  assert.equal(grid.next_month, '2027-01');
  assert.equal(grid.previous_month, '2026-11');
  assert.equal(grid.weeks.flat().find(d => d?.day === 8).label, '08/12/2026: Some hours blocked, 3 bookings, 1 cancelled');
});
