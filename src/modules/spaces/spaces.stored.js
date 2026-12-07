/**
 * Reads JSON columns from both the legacy text schema and native JSON results.
 *
 * @param {unknown} value - The stored column.
 * @param {unknown} fallback - The expected empty value.
 * @returns {unknown} Decoded data, or the fallback for absent or malformed JSON.
 */
function storedJson(value, fallback) {
  if (value == null || value === '') return fallback;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(value) ?? fallback;
  } catch {
    return fallback;
  }
}

/**
 * Returns the entries of a list column. Older records can contain an empty object or null.
 *
 * @param {unknown} value - The stored list.
 * @returns {Array} Its list entries.
 */
function storedList(value) {
  const list = storedJson(value, []);
  return Array.isArray(list) ? list : [];
}

/**
 * Reads positive lookup IDs from a space's stored activity and amenity lists.
 *
 * @param {unknown} value - The list column.
 * @returns {number[]} The numeric IDs in stored order.
 */
function idList(value) {
  return storedList(value).map(Number).filter(id => Number.isSafeInteger(id) && id > 0);
}

module.exports = { storedJson, storedList, idList };
