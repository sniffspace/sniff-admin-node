// The part of the publish check that needs the database (design 14, P4.6): the page's links to this site,
// and its title and description for search engines. It only reads, and it never blocks anything itself:
// the editor decides what stops publishing. Every lookup goes through an index, except the title, whose
// table holds one row per screen.
const { sequelize } = require("../../bootstrap/database");
const { isAppRoute } = require("./builder.address");

const TITLES_NAMED = 5;
const SQL = Object.freeze({
  /* Through uq_page_address: main rows only, in the bin or not. */
  PAGES: "SELECT entry_key, page_address, name, state, deleted_date FROM dtm_page WHERE page_address IN (:addresses)",
  /* Through uq_page_redirect_from. */
  REDIRECTS: "SELECT from_path FROM dtm_page_redirect WHERE from_path IN (:paths) AND deleted_date IS NULL",
  SEO: "SELECT title, description FROM seo_meta WHERE page_key = :key LIMIT 1",
  SAME_TITLE: "SELECT page_key FROM seo_meta WHERE title = :title AND page_key <> :key AND page_type = 'static' ORDER BY page_key LIMIT 20",
  /* Through uq_page_main_entry. */
  NAMES: "SELECT entry_key, name, deleted_date FROM dtm_page WHERE main_entry IN (:entries)",
});
const rowsOf = async (sql, replacements) => (await sequelize.query(sql, { replacements }))[0];
const filled = (value) => typeof value === "string" && value.trim() !== "";

/**
 * The page part of a link to this site, as dtm_page keeps it.
 *
 * @param {string} link - A link from the page.
 * @returns {string} The address without slashes around it, or "" when there is nothing to look up:
 *   the homepage, another site, an anchor, or a file.
 */
function pageAddress(link) {
  if (!link.startsWith("/") || link.startsWith("//")) return "";
  const path = link.split(/[?#]/)[0].replace(/^\/+|\/+$/g, "").toLowerCase();
  return /\.[a-z0-9]{1,5}$/.test(path) ? "" : path;
}

/**
 * Finds the links visitors could not open.
 *
 * @param {string} key - The page being published: a link to itself works once it is live.
 * @param {string[]} links - The page's links.
 * @returns {Promise<Array<{address: string, problem: ("bin"|"unpublished"|"unknown"), name: (string|null)}>>} One entry per link with a problem.
 */
async function brokenLinks(key, links) {
  const wanted = [...new Set(links)].map((link) => ({ link, address: pageAddress(link) })).filter((item) => item.address);
  if (!wanted.length) return [];
  const addresses = [...new Set(wanted.map((item) => item.address))];
  const [pages, redirects] = await Promise.all([
    rowsOf(SQL.PAGES, { addresses }),
    rowsOf(SQL.REDIRECTS, { paths: addresses.map((address) => "/" + address) }),
  ]);
  const pageAt = new Map(pages.map((page) => [String(page.page_address).toLowerCase(), page]));
  const forwarded = new Set(redirects.map((row) => String(row.from_path).toLowerCase()));
  return wanted.flatMap(({ link, address }) => {
    const page = pageAt.get(address);
    if (forwarded.has("/" + address) || page?.entry_key === key) return [];
    if (page?.deleted_date) return [{ address: link, problem: "bin", name: page.name }];
    if (page?.state === "published" || isAppRoute(address.split("/")[0])) return [];
    return [{ address: link, problem: page ? "unpublished" : "unknown", name: page?.name ?? null }];
  });
}

/**
 * Says whether the page has its own title and description for search engines.
 *
 * @param {string} key - The page.
 * @returns {Promise<{title: boolean, description: boolean, same_title: string[]}>} What is filled in, and up to
 *   five other pages that use the same title.
 */
async function searchWords(key) {
  const [row] = await rowsOf(SQL.SEO, { key });
  const answer = { title: filled(row?.title), description: filled(row?.description), same_title: [] };
  if (!answer.title) return answer;
  const same = (await rowsOf(SQL.SAME_TITLE, { title: row.title, key })).map((other) => other.page_key);
  if (!same.length) return answer;
  const named = new Map((await rowsOf(SQL.NAMES, { entries: same.map((other) => "page:" + other) })).map((page) => [page.entry_key, page]));
  answer.same_title = same.filter((other) => !named.get(other)?.deleted_date).map((other) => named.get(other)?.name || other).slice(0, TITLES_NAMED);
  return answer;
}

/**
 * Checks a page's links and search words before it is published.
 *
 * @param {string} key - The page's key.
 * @param {string[]} links - The links in the page as it stands in the editor.
 * @returns {Promise<object>} The outcome, with `links` and `seo`.
 */
async function publishCheck(key, links) {
  const [broken, seo] = await Promise.all([brokenLinks(key, links), searchWords(key)]);
  return { status: "1", code: 200, type: "builder_publish_check", message: "Page checked.", data: { links: broken, seo } };
}

module.exports = { SQL, publishCheck };
