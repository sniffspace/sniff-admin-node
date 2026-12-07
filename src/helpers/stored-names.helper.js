// Names that were copied into a row when the row was written - a dtm_log entry, a space's history, a refund record,
// a booking's guest and host - hold the person's MASKED surname: the writers take it from dtm_user (proven on staging
// on 4 Dec 2026: every one of the newest 20,000 dtm_log names with a person behind it was a masked copy). The owner's
// rule of 4 Dec 2026 is that once the access code is entered real details show everywhere until the window ends, so
// such a name is rebuilt from the person's first name in dtm_user and their real surname from the sign-in service.
// Anyone not read - before the code, still being read, or unknown to the service - keeps the copy as it was written.
const { sequelize } = require("../bootstrap/database");
const { showsReal } = require("./list-identity.helper");

/** At most this many people's first names in one read (a page of rows names far fewer). */
const MAX_IDS = 500;

/**
 * The first names dtm_user holds for a handful of people, read by primary key.
 *
 * @param {Array<number|string|null|undefined>} ids - The people; blanks, zeros and repeats are dropped.
 * @returns {Promise<Map<number, string>>} id -> first name (trimmed); a person dtm_user no longer holds is absent.
 */
const firstNamesOf = async (ids) => {
  const wanted = [...new Set((ids || []).map(Number).filter((id) => Number.isInteger(id) && id > 0))].slice(0, MAX_IDS);
  if (!wanted.length) return new Map();
  const [rows] = await sequelize.query("SELECT id, firstname FROM dtm_user WHERE id IN (:ids)", { replacements: { ids: wanted } });
  return new Map(rows.map((r) => [Number(r.id), String(r.firstname || "").trim()]));
};

/**
 * The name to show for a person whose name was copied into a row when it was written.
 *
 * @param {object} args - What is known about the person.
 * @param {number|string|null} args.id - The person (dtm_user id); none means only the copy can be shown.
 * @param {string|null} args.stored - The name as it was written into the row.
 * @param {boolean} args.revealed - The session has entered its access code.
 * @param {object|null} args.lookup - identity.forList's or identity.lookup's answer that covers this person.
 * @param {Map<number, string>} args.firstNames - firstNamesOf's answer for the same people.
 * @returns {string} The first name with the real surname once the person has been read, otherwise the copy (trimmed).
 */
const nameFor = ({ id, stored, revealed, lookup, firstNames }) => {
  const copy = String(stored || "").trim();
  if (!id || !showsReal(revealed, lookup, id)) return copy;
  const real = lookup.byId.get(Number(id));
  const first = firstNames && firstNames.get(Number(id));
  /* Unknown to the sign-in service, or gone from dtm_user: the copy as written is the best there is. */
  if (!real || !first) return copy;
  return [first, String(real.lastname || "").trim()].filter(Boolean).join(" ") || copy;
};

module.exports = { firstNamesOf, nameFor, MAX_IDS };
