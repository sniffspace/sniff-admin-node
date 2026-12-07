const queries = require('./dashboard.queries');
const { cached, filterOptions, STATES } = require('./dashboard.helper');
const { parseListQuery } = require('../../helpers/pagination.helper');

const spaceLayer = { key: 'spaces', label: 'Spaces' };
const number = new Intl.NumberFormat('en-AU');
const locality = row => [row.suburb, row.state, row.postcode].map(value => String(value ?? '').trim()).filter(Boolean).join(' ');
const quantity = amount => number.format(amount) + (amount === 1 ? ' space' : ' spaces');

/**
 * Groups only identical saved property coordinates and preserves every unlocated record.
 *
 * @param {object[]} rows - One count per physical space in ascending space ID order.
 * @returns {object} Counted pins, lookup maps, geographic bounds and exact coverage.
 */
function groupSites(rows) {
  const positions = new Map(), pinForSite = new Map(), members = new Map();
  let total = 0, mapped = 0, bounds = null;
  for (const row of rows) {
    const count = Number(row.count), id = Number(row.site_id);
    total += count;
    const latitude = Number(row.latitude), longitude = Number(row.longitude);
    if (!id || !Number.isFinite(latitude) || !Number.isFinite(longitude) || !latitude || !longitude ||
        Math.abs(latitude) > 90 || Math.abs(longitude) > 180) continue;
    const position = latitude + ',' + longitude;
    let pin = positions.get(position);
    if (!pin) {
      pin = { id, label: String(row.name || 'Space ' + id), locality: locality(row), latitude, longitude, count: 0 };
      positions.set(position, pin);
      members.set(id, []);
    }
    members.get(pin.id).push(id);
    pinForSite.set(id, pin.id);
    pin.count += count;
    mapped += count;
    bounds = bounds ? { north: Math.max(bounds.north, latitude), south: Math.min(bounds.south, latitude),
      east: Math.max(bounds.east, longitude), west: Math.min(bounds.west, longitude) } :
      { north: latitude, south: latitude, east: longitude, west: longitude };
  }
  const pins = [...positions.values()].map(pin => {
    const venues = members.get(pin.id).length;
    const label = venues > 1 ? number.format(venues) + ' spaces at this location' : pin.label;
    return { ...pin, label, summary: quantity(pin.count), accessible_label: label + ', ' + quantity(pin.count) };
  }).sort((a, b) => b.count - a.count || a.id - b.id);
  return { pins, members, pinForSite, bounds, total, mapped, missing: total - mapped };
}

/**
 * Formats one space for the map list and its details panel.
 *
 * @param {object} row - A listing with its permitted address fields.
 * @param {Map} pinForSite - Saved space IDs and their pin IDs.
 * @returns {object} The space's status, location and detail link.
 */
function record(row, pinForSite) {
  const id = Number(row.record_id);
  const status = Number(row.isdraft) === 1 ? 'Draft' : Number(row.isactive) === 1 ? 'Active' : 'Inactive';
  return { id, title: String(row.name || 'Space ' + id), detail: 'Space ' + (row.reference || id) + ' · ' + status,
    pin_id: pinForSite.get(Number(row.site_id)) ?? null, locality: locality(row), address: listingAddress(row) || null,
    address_label: 'Space address', venue: null, pin_note: null, href: '/spaces/' + id, action: 'Open space' };
}

/**
 * Preserves a saved listing address and fills missing street or locality components from that same listing.
 *
 * @param {object} row - The gated address fields of one space.
 * @returns {string} Its saved street address, or an empty string when no street is recorded.
 */
function listingAddress(row) {
  const unit = [row.flatNumber, row.streetNumber].filter(Boolean).join('/');
  const street = String(row.street || '').trim() || (row.streetName ? [unit, row.streetName, row.streetType].filter(Boolean).join(' ') : '');
  if (!street) return '';
  const normal = value => String(value).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const saved = ' ' + normal(street) + ' ';
  const rest = [row.suburb, row.state, row.postcode].filter(part => part && !saved.includes(' ' + normal(part) + ' ')).join(' ');
  return [street, rest].filter(Boolean).join(', ');
}

/**
 * Serves real location pins and one exact server-paginated page of records for permitted spaces.
 *
 * @param {object} filters - Validated reporting, location, search and paging filters.
 * @param {string[]} permissions - The current administrator's module permissions.
 * @param {boolean} revealed - Whether the existing access-code window permits street addresses.
 * @returns {Promise<object|null>} The space map, or null when the requested layer is unavailable.
 */
async function records(filters, permissions, revealed) {
  if (filters.layer && filters.layer !== 'spaces') return null;
  if (!permissions.includes('spaces.view')) return filters.layer ? null : { layers: [], pins: [], rows: [] };
  const options = { stateSpellings: STATES[filters.state], search: filters.search || '' };
  const sites = await cached(JSON.stringify(['space-map-pins', filters.state || null, options.search]),
    async () => groupSites(await queries.mapSites(options)), { refresh: filters.refresh === '1' });
  const pin = filters.pin ? sites.pins.find(item => item.id === filters.pin) : null;
  const paging = parseListQuery(filters, { defaultPerPage: 10 });
  const page = filters.pin && !pin ? { rows: [], total: 0, page: 1 } : await queries.mapRecords({
    ...options, ids: pin ? sites.members.get(pin.id) : null, unlocated: filters.unlocated === '1',
    search: filters.search, revealed, page: paging.page, perPage: paging.perPage,
  });
  const stateName = filterOptions.states.find(item => item.value === filters.state)?.label;
  const emptyMessage = filters.unlocated ? 'These spaces have no saved coordinates.' :
    sites.missing ? 'The matching spaces have no saved coordinates. Their details are in the list.' :
    filters.search ? 'No spaces match this search.' : 'No spaces' + (stateName ? ' in ' + stateName : '') + '.';
  const rows = page.rows.map(row => record(row, sites.pinForSite));
  return { layers: [spaceLayer], layer: 'spaces', scope: 'Current space listings', pins: sites.pins,
    bounds: sites.bounds, selected: pin ?? null, missing: sites.missing, mapped: sites.mapped, inventory_total: sites.total,
    coverage: number.format(sites.mapped) + ' of ' + quantity(sites.total) + ' mapped',
    missing_label: number.format(sites.missing) + ' without coordinates', empty_message: emptyMessage, next_period: null,
    identity_revealed: revealed,
    preview_rows: pin ? rows.slice(0, 3) : [], rows, total: page.total, page: page.page, per_page: paging.perPage };
}

module.exports = { groupSites, records, record };
