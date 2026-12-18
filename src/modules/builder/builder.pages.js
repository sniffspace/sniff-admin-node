const { sequelize } = require("../../bootstrap/database");
const { searchWords, wordGroups } = require("../../helpers/search.helper");

const SORTS = Object.freeze({ name: "p.name", slug: "p.slug", state: "p.state" });

/**
 * Lists editable block pages and their draft markers without fetching any page content.
 *
 * @param {{search?:string}} filters - The editor's search.
 * @param {object} paging - Validated server pagination and sort.
 * @returns {Promise<object>} Matching rows and the exact total.
 */
async function list({ search }, { page, perPage, offset, sort, order }) {
  /* Owner, 18 Dec 2026: every word must be found, each anywhere in the name or the address. */
  const found = wordGroups(searchWords(search).map((text) => ({ text })), (w) => [`p.name LIKE ${w.like}`, `p.slug LIKE ${w.like}`]);
  const from = " FROM dtm_page p WHERE p.kind = 'page' AND p.parent_id IS NULL AND p.content_type = 'blocks' AND p.deleted_date IS NULL" + (found.sql ? ` AND ${found.sql}` : "");
  const replacements = { limit: perPage, offset, ...found.replacements };
  const direction = order === "desc" ? "DESC" : "ASC";
  const column = Object.hasOwn(SORTS, sort) ? SORTS[sort] : SORTS.name;
  const select = "SELECT p.id, p.entry_key AS `key`, p.name, p.slug, p.state, p.version_no AS live_version, p.serve_from_builder, (SELECT d.version_no FROM dtm_page d WHERE d.open_draft_of = p.id) AS draft_version";
  const [[rows], [[count]]] = await Promise.all([
    sequelize.query(`${select}${from} ORDER BY ${column} ${direction}, p.id ${direction} LIMIT :limit OFFSET :offset`, { replacements }),
    sequelize.query("SELECT COUNT(*) AS total" + from, { replacements }),
  ]);
  return { rows, total: Number(count.total), page, perPage };
}

module.exports = { list, SORTS };
