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

/* The admin's list search rule (owner, 18 Dec 2026: "96B" found nothing although booking 50096B exists, and every
   module should search like full text): every word typed must be found, anywhere inside a name, code or reference,
   in any order. A MySQL FULLTEXT index cannot do this - it matches whole words, so "96B" is not found inside
   "50096B" - and a LIKE over the searched columns of these tables answers in milliseconds. */
const MAX_WORDS = 5;

/**
 * Tidies what was typed: one space between words, none at either end, and a leading "#" dropped in front of a
 * code, because the lists print a booking as "#50096B".
 *
 * @param {string} input - The search as typed.
 * @returns {string} The tidied search.
 */
function cleanSearch(input) {
  return String(input || '').replace(/\s+/g, ' ').trim().replace(/^#+\s*(?=\d)/, '');
}

/**
 * The words of a search, each to be found somewhere in the record: a leading "#" in front of a code dropped, the
 * same word asked once, at most five words.
 *
 * @param {string} input - The search as typed.
 * @returns {string[]} The words, in the order typed.
 */
function searchWords(input) {
  const seen = new Set();
  const words = [];
  for (const raw of cleanSearch(input).split(' ')) {
    const word = raw.replace(/^#+(?=\d)/, '');
    if (!word || seen.has(word.toLowerCase())) continue;
    seen.add(word.toLowerCase());
    words.push(word);
    if (words.length === MAX_WORDS) break;
  }
  return words;
}

/**
 * Escapes the LIKE wildcards in text, so what the admin typed is matched literally.
 *
 * @param {string} text - Typed text.
 * @returns {string} The text with %, _ and \ escaped.
 */
function escapeLike(text) {
  return String(text).replace(/[\\%_]/g, ch => '\\' + ch);
}

/**
 * The LIKE pattern that finds a word anywhere inside a value.
 *
 * @param {string} word - One search word.
 * @returns {string} The escaped word between SQL wildcards.
 */
function anywhere(word) {
  return '%' + escapeLike(word) + '%';
}

/**
 * True for a word of digits only, which also names a record by its id.
 *
 * @param {string} word - One search word.
 * @returns {boolean} Whether the word is a whole number of at most ten digits.
 */
function isNumber(word) {
  return /^\d{1,10}$/.test(String(word));
}

/**
 * Splits a cleaned search into its words and finds, word by word, the people whose real surname, email or mobile
 * matches (owner, 18 Dec 2026: every word must be found, in any field). Short booking codes stay local. Customer
 * pickers can also find numeric email fragments using a lower threshold.
 *
 * @param {string} search - The cleaned search text.
 * @param {(text: string) => Promise<{ok: boolean, ids?: number[]}>} findPeople - The identity index lookup.
 * @param {number} [minimumDigits=6] - Shorter numbers search only local fields.
 * @returns {Promise<{words: Array<{text: string, people?: number[]}>, unavailable: boolean}>} The words, and whether
 *   the index could not answer for a word that is not a number.
 */
async function wordsWithPeople(search, findPeople, minimumDigits = 6) {
  let unavailable = false;
  const words = await Promise.all(searchWords(search).map(async (text) => {
    const number = isNumber(text);
    if (number ? text.length < minimumDigits : text.length < 2) return { text };
    const found = await findPeople(text);
    if (found.partial) unavailable = true;
    if (found.ok) return { text, people: found.ids };
    if (!number || minimumDigits === 3) unavailable = true;
    return { text };
  }));
  return { words, unavailable };
}

/**
 * Builds the WHERE part of a list search: one group per word, every group required (AND); inside a group the word
 * may match any of the fields the list searches (OR). Each word binds :like<i> (the word anywhere), a number word
 * also :num<i> (an exact id), and a word with people :people<i>.
 *
 * @param {Array<{text: string, people?: number[]}>} words - The words, as wordsWithPeople returns them.
 * @param {(word: {text: string, like: string, num: string|null, people: string|null}) => string[]} partsFor - The
 *   field conditions for one word, using the placeholders it is given.
 * @returns {{sql: string, replacements: object}} The condition ("" when there are no words) and its values.
 */
function wordGroups(words, partsFor) {
  const replacements = {};
  const groups = words.map((word, i) => {
    replacements[`like${i}`] = anywhere(word.text);
    const number = isNumber(word.text);
    if (number) replacements[`num${i}`] = Number(word.text);
    const people = word.people && word.people.length ? word.people : null;
    if (people) replacements[`people${i}`] = people;
    const parts = partsFor({ text: word.text, like: `:like${i}`, num: number ? `:num${i}` : null, people: people ? `:people${i}` : null });
    return `(${parts.join(" OR ")})`;
  });
  return { sql: groups.length ? `(${groups.join(" AND ")})` : "", replacements };
}

/**
 * Matches a numeric search word against the digits of each permitted identifier.
 * Keep equality for zero-padded input. Selected filter IDs bypass this helper.
 *
 * @param {string[]} columns - Trusted column names supplied by the query.
 * @param {string|null} number - Bound placeholder for the exact numeric value.
 * @param {string} pattern - Bound placeholder for the literal digit fragment.
 * @returns {string[]} Alternatives for this word only.
 */
function numberMatches(columns, number, pattern) {
  if (!number) return [];
  return [
    ...columns.map(column => `${column} = ${number}`),
    ...columns.map(column => `CAST(${column} AS CHAR) LIKE ${pattern}`),
  ];
}

/**
 * Keeps names, account numbers and visible mobile digits in sync for the Users list and its pickers.
 * The identity service supplies IDs only. The access gate still controls every displayed value.
 *
 * @param {{text:string, like:string, num:string|null, people:string|null}} word - One bound word.
 * @returns {string[]} Alternative matches for the existing user alias.
 */
function customerMatches(word) {
  const { text, like, num, people } = word;
  return [
    `u.firstname LIKE ${like} COLLATE utf8mb4_unicode_ci`,
    ...numberMatches(["u.id"], num, like),
    ...(/^\d{1,20}$/.test(text) ? [`CAST(u.accountid AS CHAR) LIKE ${like}`] : []),
    ...(/^\d{3,15}$/.test(text) ? [`u.mobile LIKE ${like}`] : []),
    ...(people ? [`u.id IN (${people})`] : []),
  ];
}

/**
 * Applies the list word rule to small catalogues already loaded by the server.
 *
 * @param {string} input - Validated search value.
 * @returns {Function} Predicate accepting the permitted fields of a single row.
 */
function catalogueSearch(input) {
  const normalise = value => String(value ?? "").normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  const words = searchWords(input).map(normalise);
  return (...fields) => {
    if (!words.length) return true;
    const values = fields.map(normalise);
    return words.every(word => values.some(value => value.includes(word)));
  };
}

module.exports = { catalogueSearch, customerMatches, numberMatches, containsPattern, spacePhraseSql, finishSearchPage, MAX_WORDS, cleanSearch, searchWords, escapeLike, anywhere, isNumber, wordsWithPeople, wordGroups };
