const { paginationView } = require('../../../helpers/pagination.helper');
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const monthName = new Intl.DateTimeFormat('en-AU', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const dayKey = d => String(d || '').slice(0, 10);
const dateLabel = d => dayKey(d).split('-').reverse().join('/');
const utcDate = d => new Date(dayKey(d) + 'T00:00:00Z');
const timeLabel = value => String(value || '').trim().toUpperCase().replace(/\s+/g, ' ').replace(/^0(?=\d)/, '').replace(/(\d)(AM|PM)$/, '$1 $2');
const clockMinutes = value => {
  const match = timeLabel(value).match(/^(\d{1,2}):(\d{2}) (AM|PM)$/);
  return match ? (Number(match[1]) % 12 + (match[3] === 'PM' ? 12 : 0)) * 60 + Number(match[2]) : null;
};
const hours = mins => mins % 60 ? (mins / 60).toFixed(1) : String(mins / 60);

/** Normalises a stored closure for filtering and display without changing its save payload.
 * @param {object} entry - A current or legacy calendar entry.
 * @returns {object} Its date limits, labels and flags.
 */
function blockDetails(entry) {
  const first = dayKey(entry.start_date || entry.specialdate);
  const date = dayKey(entry.specialdate) || first;
  const last = Number(entry.issingleday) === 0 && entry.end_date ? dayKey(entry.end_date) : date;
  const repeat = String(entry.allday) === '2';
  const closed = Number(entry.mark_as_close) === 1 || (!entry.start_time && !entry.end_time);
  const weekday = utcDate(date).getUTCDay();
  return { first, last, closed, repeat, weekday, when: last !== first ? dateLabel(first) + ' to ' + dateLabel(last) : dateLabel(date),
    hours: closed ? 'Closed all day' : timeLabel(entry.start_time) + ' – ' + timeLabel(entry.end_time) + ' blocked',
    repeat_label: repeat && DAYS[weekday] ? 'Every ' + DAYS[weekday] + ' from then on' : null };
}

/** Builds one page of saved blocks or a read-only preview of an editor's changes.
 * @param {Array} blocks - The stored entries with their stable original indices.
 * @param {string} today - The current day at the space.
 * @param {object} query - Filter and page selection.
 * @param {object} draft - Unsaved additions and removed original indices.
 * @returns {object} Only the requested rows, counts and navigation.
 */
function blockPage(blocks, today, query = {}, draft = {}) {
  const removed = new Set(draft.removed_indexes || []);
  const stored = blocks.filter(b => b.entry && !removed.has(b.index)).map(b => ({ index: b.index, entry: b.entry, fromOldSite: b.from_old_site, added: false }));
  const added = (draft.added || []).map((entry, index) => ({ index, entry, fromOldSite: false, added: true }));
  const all = [...added, ...stored].map(b => ({ ...b, detail: blockDetails(b.entry) }));
  const matches = all.filter(b => {
    const d = b.detail;
    const past = !d.repeat && d.last < today;
    const when = query.when || 'upcoming';
    if ((when === 'upcoming' && past) || (when === 'past' && !past)) return false;
    if ((query.from && !d.repeat && d.last < query.from) || (query.to && d.first > query.to)) return false;
    if (d.repeat && query.from && query.to) {
      const start = utcDate(query.from > d.first ? query.from : d.first);
      start.setUTCDate(start.getUTCDate() + (d.weekday - start.getUTCDay() + 7) % 7);
      if (start > utcDate(query.to)) return false;
    }
    return !(query.kind === 'closed' && !d.closed || query.kind === 'hours' && d.closed ||
      query.kind === 'repeat' && !d.repeat || query.kind === 'old_site' && !b.fromOldSite);
  }).sort((a, b) => Number(b.added) - Number(a.added) || a.detail.first.localeCompare(b.detail.first) || a.index - b.index);
  const total = matches.length;
  const per_page = query.per_page || 10;
  const page = Math.min(query.page || 1, Math.max(1, Math.ceil(total / per_page)));
  const offset = (page - 1) * per_page;
  const rows = matches.slice(offset, offset + per_page).map(b => ({ key: (b.added ? 'a' : 's') + b.index,
    index: b.index, added: b.added, fromOldSite: b.fromOldSite, date: dayKey(b.entry.specialdate),
    when: b.detail.when, hours: b.detail.hours, repeat: b.detail.repeat_label }));
  return { rows, total, all_count: all.length, ahead: all.filter(b => b.detail.repeat || b.detail.last >= today).length,
    pagination: paginationView({ page, per_page, total, rowCount: rows.length }) };
}

/** Describes weekly opening hours, including spans crossing midnight.
 * @param {object} working - The stored daily start and finish times.
 * @returns {object} Display-ready opening hours and timeline positions.
 */
function weekSummary(working) {
  let total = 0;
  let open_days = 0;
  const rows = [...DAYS.slice(1), DAYS[0]].map(day => {
    const labels = [], segments = [];
    let minutes = 0;
    for (const [i, raw] of (working.start_time?.[day] || []).entries()) {
      const from = timeLabel(raw), to = timeLabel(working.end_time?.[day]?.[i]);
      const a = clockMinutes(from), b = clockMinutes(to);
      if (a === null || b === null) continue;
      labels.push({ from, to });
      minutes += b > a ? b - a : 1440 - a + b;
      for (const [start, end] of b > a ? [[a, b]] : [[a, 1440], [0, b]]) {
        segments.push({ left: start / 1440 * 100, width: (end - start) / 1440 * 100 });
      }
    }
    total += minutes;
    if (labels.length) open_days++;
    return { day, short: day.slice(0, 3), segments, label: day + (labels.length ? ': open ' + labels.map(x => x.from + ' to ' + x.to).join(', ') : ': closed'),
      windows: labels.length ? labels.map(x => x.from + '–' + x.to).join(' · ') : 'Closed', duration: labels.length ? hours(minutes) + ' h' : '' };
  });
  return { rows, hours: hours(total), open_days };
}

/** Builds the selected month from space-local opening rules and the grouped SQL counts.
 * @param {string} month - Selected YYYY-MM.
 * @param {object} calendar - Space-local dates, hours and blocks.
 * @param {Array} bookings - Counts already grouped by date in SQL.
 * @returns {object} Calendar rows and available month destinations.
 */
function monthGrid(month, calendar, bookings) {
  const first = utcDate(month + '-01');
  const byDay = new Map(bookings.map(b => [b.date, b]));
  const blocks = calendar.blocks.filter(b => b.entry).map(b => blockDetails(b.entry));
  const shift = n => new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + n, 1)).toISOString().slice(0, 7);
  const cells = Array((first.getUTCDay() + 6) % 7).fill(null);
  for (let d = new Date(first); d.getUTCMonth() === first.getUTCMonth(); d.setUTCDate(d.getUTCDate() + 1)) {
    const key = d.toISOString().slice(0, 10), wd = d.getUTCDay();
    const hits = blocks.filter(b => key >= b.first && (b.repeat ? wd === b.weekday : key <= b.last));
    const all = hits.some(b => b.closed), partial = !all && hits.length > 0;
    const open = Boolean(calendar.working_hours.start_time?.[DAYS[wd]]?.length);
    const early = Boolean(calendar.first_available_date && key < calendar.first_available_date);
    const state = !open ? 'Closed' : all ? 'Blocked' : early ? 'Not open yet' : partial ? 'Some hours blocked' : 'Open';
    const counts = byDay.get(key), booked = (counts?.upcoming || 0) + (counts?.completed || 0);
    const label = dateLabel(key) + ': ' + state + (booked ? ', ' + booked + (booked === 1 ? ' booking' : ' bookings') : '') + (counts?.cancelled ? ', ' + counts.cancelled + ' cancelled' : '');
    cells.push({ day: d.getUTCDate(), date: key, label, closed: !open || early, blocked: all, partial,
      past: key < calendar.today, today: key === calendar.today, booked,
      tag: all ? 'Blocked' : partial ? 'Hours blocked' : !open ? 'Closed' : null });
  }
  while (cells.length % 7) cells.push(null);
  const weeks = [];
  for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7));
  return { title: monthName.format(first), previous_month: shift(-1), next_month: shift(1), this_month: calendar.today.slice(0, 7), weeks };
}

module.exports = { blockPage, weekSummary, monthGrid, blockDetails, timeLabel };
