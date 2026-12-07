const Joi = require("joi");
const { listQuerySchema, searchField } = require("../../helpers/pagination.helper");
const { day } = require("../dashboard/dashboard.validator");
const { STATE_CODES } = require("../dashboard/dashboard.helper");
const { SORTS, STATUS_SQL } = require("./spaces.queries");

const STATUSES = Object.keys(STATUS_SQL);
const amount = (label, max) =>
  Joi.number().min(0).max(max).messages({ "number.base": `${label} must be a number.`, "number.min": `${label} cannot be below 0.`, "number.max": `${label} cannot be above ${max}.` });

const list = listQuerySchema(Object.keys(SORTS))
  .keys({
    status: Joi.array()
      .items(Joi.string().valid(...STATUSES).messages({ "any.only": `Status must be one of ${STATUSES.join(", ")}.` }))
      .single()
      .unique(),
    state: Joi.string().trim().uppercase().valid(...STATE_CODES).messages({ "any.only": `State must be one of ${STATE_CODES.join(", ")}.` }),
    host_id: Joi.number().integer().min(1).max(2147483647).messages({ "number.base": "That host id is not valid.", "number.min": "That host id is not valid." }),
    created_from: day("Created from"),
    created_to: day("Created to"),
    live_from: day("Live from"),
    live_to: day("Live to"),
    price_min: amount("Minimum price", 100000),
    price_max: amount("Maximum price", 100000),
    dogs_min: Joi.number().integer().min(1).max(100).messages({ "number.base": "Minimum dogs must be a whole number.", "number.integer": "Minimum dogs must be a whole number.", "number.min": "Minimum dogs must be at least 1." }),
    rating_min: Joi.number().min(0).max(5).messages({ "number.base": "Minimum rating must be a number.", "number.max": "Minimum rating cannot be above 5." }),
    has_reviews: Joi.string().valid("0", "1").messages({ "any.only": "Reviews must be 0 or 1." }),
  })
  .custom((v, helpers) => {
    if (v.created_from && v.created_to && v.created_from > v.created_to) return helpers.message("“Created from” must be on or before “Created to”.");
    if (v.live_from && v.live_to && v.live_from > v.live_to) return helpers.message("“Live from” must be on or before “Live to”.");
    if (v.price_min !== undefined && v.price_max !== undefined && v.price_min > v.price_max) return helpers.message("The minimum price must not be above the maximum price.");
    return v;
  });

const id = (label) =>
  Joi.number().integer().min(1).max(2147483647).required().messages({ "number.base": `That ${label} id is not valid.`, "number.integer": `That ${label} id is not valid.`, "number.min": `That ${label} id is not valid.`, "number.max": `That ${label} id is not valid.`, "any.required": `The ${label} id is missing.` });
const page = Joi.number().integer().min(1).max(100000).default(1).messages({ "number.base": "Page must be a whole number.", "number.min": "Page must be 1 or more." });
/* The same choices as every list (pagination.helper PER_PAGE_OPTIONS, the client's Pagination). */
const perPage = Joi.number().integer().valid(10, 25, 50, 100).default(25).messages({ "any.only": "Rows per page must be 10, 25, 50 or 100." });
const yes = (label) => Joi.boolean().strict().required().messages({ "boolean.base": `${label} must be true or false.`, "any.required": `${label} is missing.` });

/* The site's free-text rule: anything except < and > (sniff-node SAFE_TEXT_PATTERN). */
const freeText = (label, max) =>
  Joi.string()
    .trim()
    .max(max)
    .pattern(/^[^<>]*$/)
    .allow("")
    .messages({ "string.max": `${label} can be up to ${max} characters.`, "string.pattern.base": `${label} can't contain < or >.`, "string.base": `${label} must be text.` });

/* "Place from postcode" on the edit form. */
const postcodeQuery = Joi.object({
  postcode: Joi.string().trim().pattern(/^[0-9]{4}$/).required().messages({ "string.pattern.base": "Please enter a valid 4-digit Australian postcode.", "any.required": "Please enter a postcode.", "string.empty": "Please enter a postcode." }),
  suburb: Joi.string().trim().max(45).allow("").messages({ "string.max": "Suburb cannot be longer than 45 characters." }),
});
/* The owner a new space's photo is uploaded for, before the space exists. */
const ownerParam = Joi.object({ ownerId: Joi.number().integer().min(1).max(2147483647).required() });
/* One month of a space's calendar. */
const month = Joi.object({
  month: Joi.string().pattern(/^(19|20)\d\d-(0[1-9]|1[0-2])$/).required().messages({ "string.pattern.base": "Month must look like 2026-11.", "any.required": "Choose a month." }),
});

const blockQuery = Joi.object({
  page: Joi.number().integer().min(1).max(100000).default(1),
  per_page: Joi.number().integer().valid(...require('../../helpers/pagination.helper').PER_PAGE_OPTIONS).default(10),
  when: Joi.string().valid('upcoming', 'past', 'all').default('upcoming'),
  kind: Joi.string().valid('all', 'closed', 'hours', 'repeat', 'old_site').default('all'),
  from: day('From'), to: day('To'),
}).custom((v, h) => v.from && v.to && v.to < v.from ? h.message('The end date must be on or after the start date.') : v);
const blockDraft = Joi.object({
  added: require('./calendar/app/middlewares/calendar.validator').saveCalendarSchema.extract('special_working_hours').required(),
  removed_indexes: Joi.array().items(Joi.number().integer().min(0)).unique().max(1000).required(),
});

module.exports = {
  blockQuery, blockDraft,
  calendarView: Joi.object({ view: Joi.string().valid('summary', 'edit') }),
  postcodeQuery,
  ownerParam,
  month,
  list,
  exportQuery: list,
  idParam: Joi.object({ id: id("space") }),
  reviewParams: Joi.object({ id: id("space"), reviewId: id("review") }),
  status: Joi.object({ active: yes("Switched on") }),
  deleteBody: Joi.object({
    confirm: Joi.string().trim().max(20).required().messages({ "any.required": "Type DELETE to confirm.", "string.empty": "Type DELETE to confirm.", "string.max": "Type DELETE to confirm." }),
  }),
  reviews: Joi.object({
    page,
    per_page: perPage,
    visibility: Joi.string().valid("all", "shown", "hidden").default("all").messages({ "any.only": "Show must be all, shown or hidden." }),
    about: Joi.string().valid("space", "guests").default("space").messages({ "any.only": "Reviews must be about the space or by its host about guests." }),
  }),
  reviewVisibility: Joi.object({ visible: yes("Shown"), reason: freeText("The reason", 500) }),
  reviewEdit: require("../reviews/reviews.validator").edit,
  reviewDelete: require("../reviews/reviews.validator").remove,
  spaceBookings: Joi.object({
    page,
    per_page: perPage,
    when: Joi.string().valid("upcoming", "past", "all").default("upcoming").messages({ "any.only": "Show must be upcoming, past or all." }),
    status: Joi.array()
      .items(Joi.string().valid("1", "3", "4").messages({ "any.only": "Status must be upcoming, cancelled or completed." }))
      .single()
      .unique(),
    from: day("From"),
    to: day("To"),
    search: searchField.pattern(/^[^<>]*$/).messages({ "string.max": "Search can be up to 100 characters.", "string.pattern.base": "Search can't contain < or >." }),
  }).custom((v, h) => (v.from && v.to && v.from > v.to ? h.message("“From” must be on or before “To”.") : v)),
  /* Space logs: the old page's three filters. */
  logs: Joi.object({
    page,
    per_page: perPage,
    /* The shared table always sends these; the log has one order (newest first) and no free search, so they are dropped. */
    sort: Joi.any().strip(),
    order: Joi.any().strip(),
    search: Joi.any().strip(),
    space_no: Joi.number().integer().min(1).max(2147483647).messages({ "number.base": "Space number must be a whole number.", "number.integer": "Space number must be a whole number.", "number.min": "Space number must be 1 or more.", "number.max": "That space number is too large." }),
    space_name: Joi.string().trim().max(100).pattern(/^[^<>]*$/).allow("").messages({ "string.max": "Space name can be up to 100 characters.", "string.pattern.base": "Space name can't contain < or >." }),
    date: Joi.string()
      .trim()
      .pattern(/^\d{4}-\d{2}-\d{2}$/)
      .custom((value, helpers) => {
        const [y, m, d] = value.split("-").map(Number);
        const real = new Date(Date.UTC(y, m - 1, d));
        return y >= 1900 && real.getUTCFullYear() === y && real.getUTCMonth() === m - 1 && real.getUTCDate() === d ? value : helpers.message("Day must be a real date, like 2026-11-30.");
      })
      .messages({ "string.pattern.base": "Day must be a real date, like 2026-11-30." }),
  }),
  history: Joi.object({
    page,
    per_page: perPage,
    source: Joi.string().valid("app", "old_site").default("app").messages({ "any.only": "The log must be app or old_site." }),
    action: Joi.string()
      .uppercase()
      .valid(...Object.keys(require("./spaces.history").ACTIONS))
      .messages({ "any.only": "That kind of change is not one the log knows." }),
  }),
};
