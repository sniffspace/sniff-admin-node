// Server-driven tables: the client sends page / per_page / sort / order (plus
// its filters); the API decides what is allowed and answers rows + total.
// Every list route uses this, so paging behaves identically everywhere and a
// bad value can never reach SQL - it falls back to the default, it never errors.
const Joi = require("joi");

const PER_PAGE_OPTIONS = Object.freeze([10, 25, 50, 100]);
const DEFAULT_PER_PAGE = 25;
const MAX_PAGE = 100000;

const toInt = (value) => {
  const number = Number(value);
  return Number.isInteger(number) ? number : NaN;
};

/**
 * @param {object} query           req.query (or req.body for POST lists)
 * @param {object} options
 * @param {string[]} options.sortable   column keys the client may sort by
 * @param {string}   options.defaultSort
 * @param {"asc"|"desc"} [options.defaultOrder]
 * @param {number}   [options.defaultPerPage]
 */
const parseListQuery = (query = {}, options = {}) => {
  const sortable = options.sortable || [];
  const defaultSort = options.defaultSort || sortable[0] || "id";
  const defaultOrder = options.defaultOrder === "asc" ? "asc" : "desc";
  const defaultPerPage = PER_PAGE_OPTIONS.includes(options.defaultPerPage) ? options.defaultPerPage : DEFAULT_PER_PAGE;

  let page = toInt(query.page);
  if (!(page >= 1)) page = 1;
  if (page > MAX_PAGE) page = MAX_PAGE;

  let perPage = toInt(query.per_page);
  if (!PER_PAGE_OPTIONS.includes(perPage)) perPage = defaultPerPage;

  const requestedSort = String(query.sort ?? "").trim();
  const sort = sortable.includes(requestedSort) ? requestedSort : defaultSort;

  const requestedOrder = String(query.order ?? "").trim().toLowerCase();
  const order = requestedOrder === "asc" || requestedOrder === "desc" ? requestedOrder : defaultOrder;

  return { page, perPage, offset: (page - 1) * perPage, limit: perPage, sort, order };
};

// Deterministic paging: the chosen column first, then `id` the same way, so two
// rows equal on the sort column never swap between page loads.
const orderClause = ({ sort, order }, { idColumn = "id" } = {}) =>
  sort === idColumn ? [[sort, order.toUpperCase()]] : [[sort, order.toUpperCase()], [idColumn, order.toUpperCase()]];

/** Keeps an optional SQL-style pair of percent signs outside the literal search term. */
const normaliseSearch = text => text.replace(/^%+([^%].*?)%+$/, "$1").trim();
const searchField = Joi.string().trim().max(100).custom(normaliseSearch).allow("");

// The Joi half: lets a list validator accept exactly these keys with friendly
// messages, while parseListQuery still decides the effective values.
const listQuerySchema = (sortable = []) =>
  Joi.object({
    page: Joi.number().integer().min(1).max(MAX_PAGE).messages({
      "number.base": "Page must be a number.",
      "number.min": "Page must be 1 or more.",
      "number.max": `Page must be ${MAX_PAGE} or less.`,
    }),
    per_page: Joi.number()
      .integer()
      .valid(...PER_PAGE_OPTIONS)
      .messages({ "any.only": `Rows per page must be one of ${PER_PAGE_OPTIONS.join(", ")}.` }),
    sort: Joi.string()
      .valid(...(sortable.length ? sortable : [""]))
      .messages({ "any.only": `Sort must be one of ${sortable.join(", ")}.` }),
    order: Joi.string().lowercase().valid("asc", "desc").messages({ "any.only": "Order must be asc or desc." }),
    search: searchField.messages({ "string.max": "Search text is too long (100 characters at most)." }),
  });

/** Builds navigation and display values for one page of returned records.
 *
 * @param {object} data - Validated paging fields and the number of rows actually returned.
 * @returns {object} The complete navigation contract rendered by the admin.
 */
function paginationView({ page, per_page, total, rowCount, total_pages }) {
  const last = total_pages ?? Math.max(1, Math.ceil(total / per_page));
  const from = rowCount ? (page - 1) * per_page + 1 : 0;
  const to = rowCount ? from + rowCount - 1 : 0;
  const display = number => number.toLocaleString('en-AU');
  const count = display(total);
  const centre = Math.min(page, last);
  const pages = [];
  const start = last <= 7 ? 1 : Math.max(2, centre - 1);
  const end = last <= 7 ? last : Math.min(last - 1, centre + 1);
  if (last > 7) {
    pages.push(1);
    if (start > 2) pages.push(null);
  }
  for (let value = start; value <= end; value++) pages.push(value);
  if (last > 7) {
    if (end < last - 1) pages.push(null);
    pages.push(last);
  }
  const summary = !total ? '0 records' : rowCount ? `Showing ${display(from)}–${display(to)} of ${count}` : `No rows on this page · ${count} records`;
  return {
    page, per_page, total_pages: last, from, to, summary, pages,
    per_page_options: PER_PAGE_OPTIONS,
    previous_page: page > 1 ? Math.min(last, page - 1) : null,
    next_page: page < last ? page + 1 : null,
    page_label: `Page ${display(page)} of ${display(last)}`,
    compact_label: `${display(page)} / ${display(last)}`,
  };
}

module.exports = { paginationView, PER_PAGE_OPTIONS, DEFAULT_PER_PAGE, MAX_PAGE, parseListQuery, orderClause, listQuerySchema, searchField, normaliseSearch };
