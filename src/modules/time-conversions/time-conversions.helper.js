const { SITE_ZONE } = require('../../helpers/clock.helper');

const states = [
  ['NSW', SITE_ZONE], ['ACT', SITE_ZONE], ['VIC', 'Australia/Melbourne'],
  ['QLD', 'Australia/Brisbane'], ['SA', 'Australia/Adelaide'], ['WA', 'Australia/Perth'],
  ['TAS', 'Australia/Hobart'], ['NT', 'Australia/Darwin'],
];
const formatters = new Map();

/**
 * Reads a recorded instant on a regional clock using its historical daylight-saving rules.
 *
 * @param {Date} instant - The instant on the timeline.
 * @param {string} zone - A validated time zone accepted by Intl.
 * @returns {{date: string, time: string, abbreviation: string}} The local clock and full calendar date.
 */
function reading(instant, zone) {
  if (!formatters.has(zone)) {
    if (formatters.size >= 256) formatters.clear();
    formatters.set(zone, new Intl.DateTimeFormat('en-AU', { timeZone: zone, year: 'numeric', month: 'short',
      day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit', hour12: true, timeZoneName: 'short' }));
  }
  const parts = Object.fromEntries(formatters.get(zone).formatToParts(instant).map(part => [part.type, part.value]));
  return {
    date: `${parts.day} ${parts.month} ${parts.year}`,
    time: `${parts.hour}:${parts.minute}:${parts.second} ${parts.dayPeriod.toLowerCase().replaceAll('.', '')}`,
    abbreviation: parts.timeZoneName,
  };
}

/**
 * Builds the display rows for one open time-conversion card without reading the database.
 *
 * @param {{instant:string,computer_zone:string,space_zone?:string}} query - The instant and the relevant clocks.
 * @returns {{rows:object[]}} The operator, Australian states, optional space and UTC in display order.
 */
function conversions({ instant, computer_zone, space_zone }) {
  const at = new Date(instant);
  const row = (kind, zone, code, note) => {
    const { date, time, abbreviation } = reading(at, zone);
    return { kind, code: code || abbreviation, note: typeof note === 'function' ? note(abbreviation) : note, time, date };
  };
  const rows = [row('computer', computer_zone, null, 'Your computer')];
  for (const [code, zone] of states) {
    rows.push(row('state', zone, code, abbr => [abbr, code === 'NSW' && 'site clock', zone === space_zone && 'this space'].filter(Boolean).join(' · ')));
  }
  if (space_zone && !states.some(([, zone]) => zone === space_zone)) rows.push(row('space', space_zone, null, 'This space'));
  rows.push(row('utc', 'UTC', 'UTC', ''));
  return { rows };
}

module.exports = { conversions };
