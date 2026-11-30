/**
 * Builds a literal substring pattern for a bound SQL parameter.
 *
 * @param {string} input - The validated search phrase.
 * @returns {string} The escaped phrase between SQL wildcards.
 */
function containsPattern(input) {
  return '%' + String(input).trim().replace(/\s+/g, ' ').replace(/[\\%_]/g, ch => '\\' + ch) + '%';
}

// Legacy space names use a binary collation. The bound pattern supplies an explicit
// case-insensitive collation on the existing utf8mb4 connection for all eight fields.
const spacePhraseSql = '(' + ['s.name', 's.suburb', 's.postcode', 's.state', 's.address', 's.streetName', 's.city', 'u.firstname']
  .map(column => column + ' LIKE :phrase COLLATE utf8mb4_unicode_ci').join(' OR ') + ')';

/**
 * Counts the full result only when the page alone cannot establish its total.
 *
 * @param {object[]} rows - At most one extra row from the matching query.
 * @param {number} limit - Requested number of rows.
 * @param {number} offset - Requested offset.
 * @param {Function} count - Reads the exact number of matches.
 * @returns {Promise<object>} The requested rows and full filtered count.
 */
async function finishSearchPage(rows, limit, offset, count) {
  const total = rows.length > limit || (!rows.length && offset > 0) ? await count() : offset + rows.length;
  return { rows: rows.slice(0, limit), total };
}

module.exports = { containsPattern, spacePhraseSql, finishSearchPage };
