// The words a space's history uses for columns that are stored as codes, lists or JSON. They match
// the form and its "Review changes" popup, so a change reads the same before and after it is saved.
const { storedJson, storedList, idList } = require('./spaces.stored');
const { dogSizes } = require('./spaces.helper');
const { blockDetails, timeLabel } = require('./calendar/calendar.presentation');
const { toDisplayText } = require('../../helpers/storedText.helper');

const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const SIZE_UNITS = Object.freeze({ 1: 'Square metre(s)', 2: 'Acre(s)', 3: 'Hectare(s)' });
/* The app reads the first; the old site's copy only matters when the first did not change. */
const PHOTO_COLUMNS = Object.freeze(['photourls_aws', 'photourls']);
/* Columns that hold choices from the lookup table. */
const NAMED = Object.freeze(['activities', 'amenities', 'thingstoconsider']);

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const withUnit = (value, unit) => (Number.isFinite(Number(value)) ? `${Number(value)} ${unit}` : value);
/* Older rows hold the numbers as "38,39" instead of a JSON list. */
const idsOf = (value) => {
  const ids = idList(value);
  return ids.length ? ids : String(value ?? '').split(',').map(Number).filter((id) => Number.isSafeInteger(id) && id > 0);
};

/**
 * Says a blocked date in words.
 *
 * @param {object} entry - The block as the calendar stores it.
 * @returns {string} Its day or days, then the hours it covers.
 */
function blockWords(entry) {
  const block = blockDetails(entry);
  const days = block.repeat ? `Every ${DAYS[(block.weekday + 6) % 7]} from ${block.when}` : block.when;
  return `${days} · ${block.closed ? 'whole day' : `${timeLabel(entry.start_time)} to ${timeLabel(entry.end_time)}`}`;
}

const LISTS = Object.freeze({
  dog_size: (value) => dogSizes(value),
  space_rules: (value) => storedList(value).filter((rule) => typeof rule === 'string').map((rule) => toDisplayText(rule, { singleLine: true })).filter(Boolean),
  special_working_hours: (value) => storedList(value).filter((entry) => entry && typeof entry === 'object').map(blockWords),
});
const TEXTS = Object.freeze({
  spacesizeunit: (value) => SIZE_UNITS[String(value).trim()] || value,
  timeperbooking: (value) => (Number(value) > 0 && Number(value) < 1 ? `${Number(value) * 60} min` : Number(value) ? plural(Number(value), 'hour') : value),
  gap_between_bookings: (value) => withUnit(value, 'min'),
  fencingheight: (value) => withUnit(value, 'feet'),
});

/**
 * Reads a list column as the names of its entries.
 *
 * @param {string} field - The column.
 * @param {unknown} value - Its stored value.
 * @param {Map<number, string>} names - The lookup choices by id.
 * @returns {string[]|null} The entries, or null when the column is not a list.
 */
function entriesOf(field, value, names) {
  if (NAMED.includes(field)) return idsOf(value).map((id) => names.get(id) || `Choice ${id}`);
  return LISTS[field] ? LISTS[field](value) : null;
}

/**
 * Reads a coded single value as the form words it.
 *
 * @param {string} field - The column.
 * @param {unknown} value - Its stored value.
 * @returns {unknown} The words, or the value itself when it needs none.
 */
function textOf(field, value) {
  return value === null || value === undefined || value === '' || !TEXTS[field] ? value : TEXTS[field](value);
}

/**
 * Reads stored opening hours as words for each day.
 *
 * @param {unknown} value - The stored start and end times by day.
 * @returns {{day: string, words: string}[]|null} The days it names, or null when it is not opening hours.
 */
function weekWords(value) {
  const hours = storedJson(value, null);
  if (!hours || typeof hours !== 'object' || !hours.start_time || typeof hours.start_time !== 'object') return null;
  const times = (side, day) => [side?.[day] ?? []].flat().filter(Boolean);
  return DAYS.map((day) => {
    const ends = times(hours.end_time, day);
    const words = times(hours.start_time, day).map((from, i) => `${timeLabel(from)} to ${timeLabel(ends[i])}`).join(', ');
    return { day, words: words || 'Closed' };
  });
}

/**
 * Says what happened to a space's photos.
 *
 * @param {object|null} before - The row before, or null for a new space.
 * @param {object|null} after - The row after, or null for a deleted space.
 * @returns {{from: string|null, to: string|null}|null} The two counts, or null when no photo changed.
 */
function photoWords(before, after) {
  const read = (row, column) => storedList(row?.[column]).filter((url) => typeof url === 'string' && url.trim());
  const key = (list) => JSON.stringify(list);
  const column = PHOTO_COLUMNS.find((name) => key(read(before, name)) !== key(read(after, name)));
  if (!column) return null;
  const a = read(before, column);
  const b = read(after, column);
  if (!before || !after) return { from: before ? plural(a.length, 'photo') : null, to: after ? plural(b.length, 'photo') : null };
  const added = b.filter((url) => !a.includes(url)).length;
  const removed = a.filter((url) => !b.includes(url)).length;
  const notes = [added && `${added} added`, removed && `${removed} removed`].filter(Boolean);
  if (a.length && b.length && a[0] !== b[0]) notes.push('new cover photo');
  else if (!notes.length) notes.push('new order');
  return { from: plural(a.length, 'photo'), to: [plural(b.length, 'photo'), ...notes].join(' · ') };
}

module.exports = { entriesOf, textOf, weekWords, photoWords, PHOTO_COLUMNS, NAMED };
