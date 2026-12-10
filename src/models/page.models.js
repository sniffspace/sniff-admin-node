// Page builder P1.2 (owner's go, 9 December 2026): the models of dtm_page (used like WordPress:
// one main row per page, header, footer, component and so on, and one row per saved version of it)
// and of the two tables added beside it, dtm_page_media and dtm_page_redirect.
//
// The tables belong to sniff-node/scripts/page-builder-tables-2026-12-09.sql, which the owner runs;
// these models only describe them, column for column (tests/page-models.test.js pins every type,
// limit, NULL rule and default against what the database holds). So:
//   - no model declares an index: the SQL file owns every key, and a model's index would be added
//     by any sync that ever ran with it;
//   - this server never syncs (bootstrap/database.js makes sync a no-op), and these models must never
//     be given to sniff-node, whose start-up sync would create dtm_page_media and dtm_page_redirect
//     from them, without their keys, on any database the SQL file has not reached yet;
//   - main_entry, page_address and open_draft_of are filled in by the database (they carry the
//     unique keys) and are never written;
//   - every datetime is kept as its Sydney wall-clock text ('YYYY-MM-DD HH:mm:ss'), the way this
//     server keeps the others: Sequelize's DATE would read a given text in this machine's own zone
//     and store it shifted;
//   - dtm_page's older columns have no default and the server is not in strict mode, so a row that
//     left one out would quietly get a zero date or a blank. Those a builder row leaves blank carry
//     the blank here; slug, name, the two dates and user_id must always be given.
const { DataTypes } = require("sequelize");
const { sequelize } = require("../bootstrap/database");

/**
 * A DATETIME column, kept as its Sydney wall-clock text.
 *
 * @param {boolean} allowNull - Whether the column may be NULL.
 * @returns {object} The attribute.
 */
const wallClock = (allowNull) => ({ type: DataTypes.STRING(19), allowNull });
/**
 * A column a builder row leaves blank: the database has no default, so the model gives the blank.
 *
 * @param {object} type - The column's type.
 * @param {*} blank - The value every new row gets unless it names one.
 * @returns {object} The attribute.
 */
const blank = (type, blank) => ({ type, allowNull: false, defaultValue: blank });
/**
 * A column a new row must always name: the database has no default for it.
 *
 * @param {object} type - The column's type.
 * @returns {object} The attribute.
 */
const required = (type) => ({ type, allowNull: false });
/**
 * A NOT NULL column with the default the database itself has.
 *
 * @param {object} type - The column's type.
 * @param {*} value - The database's default.
 * @returns {object} The attribute.
 */
const withDefault = (type, value) => ({ type, allowNull: false, defaultValue: value });
/**
 * A column that may be NULL and has no default.
 *
 * @param {object} type - The column's type.
 * @returns {object} The attribute.
 */
const optional = (type) => ({ type, allowNull: true });

const Page = sequelize.define(
  "Page",
  {
    id: { type: DataTypes.INTEGER, allowNull: false, primaryKey: true, autoIncrement: true },
    // The old site's columns, kept as they are.
    slug: required(DataTypes.STRING(500)), // a page's address without the leading slash; '' is the home page
    name: required(DataTypes.STRING(500)), // the name shown in the admin
    description: blank(DataTypes.TEXT("medium"), ""),
    image_name: blank(DataTypes.STRING(500), ""),
    image_title: blank(DataTypes.STRING(100), ""),
    image_alt: blank(DataTypes.STRING(100), ""),
    gallery_image: blank(DataTypes.TEXT("medium"), ""),
    meta_title: blank(DataTypes.STRING(100), ""),
    meta_description: blank(DataTypes.STRING(200), ""),
    meta_keyword: blank(DataTypes.STRING(200), ""),
    sort_order: blank(DataTypes.INTEGER, 0),
    status: blank(DataTypes.ENUM("0", "1"), "0"), // the old site's own switch: builder rows keep '0'
    created_date: wallClock(false),
    updated_date: wallClock(false),
    user_id: required(DataTypes.INTEGER), // who made the row
    image2: blank(DataTypes.STRING(100), ""),
    // The page builder's columns (design section 9.2).
    kind: withDefault(DataTypes.STRING(20), "old_page"),
    entry_key: optional(DataTypes.STRING(100)),
    parent_id: optional(DataTypes.INTEGER), // on a version row, its main row
    state: withDefault(DataTypes.STRING(20), ""),
    version_no: withDefault(DataTypes.INTEGER.UNSIGNED, 0),
    lock_version: withDefault(DataTypes.INTEGER.UNSIGNED, 0),
    content_type: withDefault(DataTypes.STRING(20), ""),
    schema_version: withDefault(DataTypes.SMALLINT.UNSIGNED, 0),
    content: optional(DataTypes.TEXT("long")),
    content_bytes: withDefault(DataTypes.INTEGER.UNSIGNED, 0),
    content_hash: optional(DataTypes.CHAR(64)),
    serve_from_builder: withDefault(DataTypes.TINYINT(1), 0),
    access_rule: withDefault(DataTypes.STRING(20), "everyone"),
    header_id: optional(DataTypes.INTEGER),
    footer_id: optional(DataTypes.INTEGER),
    publish_at: wallClock(true),
    published_date: wallClock(true),
    published_by: optional(DataTypes.INTEGER),
    restored_from_id: optional(DataTypes.INTEGER),
    note: optional(DataTypes.STRING(255)),
    editing_by: optional(DataTypes.INTEGER),
    editing_since: wallClock(true),
    updated_by: optional(DataTypes.INTEGER),
    deleted_date: wallClock(true),
    // Filled in by the database; never written.
    main_entry: optional(DataTypes.STRING(130)),
    page_address: optional(DataTypes.STRING(500)),
    open_draft_of: optional(DataTypes.INTEGER),
  },
  { tableName: "dtm_page" },
);

const PageMedia = sequelize.define(
  "PageMedia",
  {
    id: { type: DataTypes.BIGINT.UNSIGNED, allowNull: false, primaryKey: true, autoIncrement: true },
    storage_key: required(DataTypes.STRING(255)), // never reused
    public_url: required(DataTypes.STRING(500)),
    mime_type: required(DataTypes.STRING(100)),
    file_bytes: required(DataTypes.INTEGER.UNSIGNED),
    width: optional(DataTypes.INTEGER.UNSIGNED),
    height: optional(DataTypes.INTEGER.UNSIGNED),
    content_hash: required(DataTypes.CHAR(64)),
    sizes: optional(DataTypes.TEXT("long")),
    alt_text: withDefault(DataTypes.STRING(255), ""),
    title: withDefault(DataTypes.STRING(150), ""),
    uploaded_by: required(DataTypes.INTEGER),
    uploaded_date: wallClock(false),
    deleted_date: wallClock(true),
  },
  { tableName: "dtm_page_media" },
);

const PageRedirect = sequelize.define(
  "PageRedirect",
  {
    id: { type: DataTypes.BIGINT.UNSIGNED, allowNull: false, primaryKey: true, autoIncrement: true },
    from_path: required(DataTypes.STRING(255)),
    to_page_id: optional(DataTypes.INTEGER),
    to_path: optional(DataTypes.STRING(500)),
    status_code: withDefault(DataTypes.SMALLINT.UNSIGNED, 301),
    created_from: withDefault(DataTypes.STRING(20), "manual"),
    created_by: required(DataTypes.INTEGER),
    created_date: wallClock(false),
    deleted_date: wallClock(true),
  },
  { tableName: "dtm_page_redirect" },
);

/** The columns the page builder's SQL added to dtm_page, in the table's order. */
const BUILDER_COLUMNS = Object.freeze(Object.keys(Page.rawAttributes).slice(Object.keys(Page.rawAttributes).indexOf("kind")));
/** The columns the database fills in itself; they carry the unique keys and are never written. */
const FILLED_BY_DATABASE = Object.freeze(["main_entry", "page_address", "open_draft_of"]);
/** The datetime columns of the three tables, all kept as Sydney wall-clock text. */
const WALL_CLOCK_COLUMNS = new Set(["created_date", "updated_date", "publish_at", "published_date", "editing_since", "deleted_date", "uploaded_date"]);

module.exports = { Page, PageMedia, PageRedirect, BUILDER_COLUMNS, FILLED_BY_DATABASE, WALL_CLOCK_COLUMNS };
