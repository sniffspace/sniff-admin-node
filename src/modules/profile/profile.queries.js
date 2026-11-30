// The signed-in admin's own profile: the SQL. One row (the admin's own - there is no id to
// choose), old myAdmin's country list (UserModel::getCountry), dtm_user's own column sizes (so
// the form, the server and the column always agree) and one UPDATE of this page's own columns.
// Every value is bound; nothing outside WRITABLE can ever be written from here.
const { sequelize } = require("../../bootstrap/database");

const select = async (sql, replacements) => {
  const [rows] = await sequelize.query(sql, { replacements });
  return rows;
};

/* What this page may write: never the password (it lives in the sign-in service), the email, the
   role or anything else. lastname / mobile are the app's MASKED copies; countrycode goes with a mobile. */
const WRITABLE = Object.freeze(["firstname", "lastname", "username", "phone", "mobile", "countrycode", "fax", "address", "suburb", "state", "country", "postcode"]);

/* The columns whose size limits a field on the form. */
const SIZED = Object.freeze(["firstname", "lastname", "username", "phone", "fax", "address", "suburb", "state", "postcode", "country"]);

const queries = {
  /** The admin's own row, by primary key. */
  async one(id) {
    const rows = await select(
      "SELECT id, firstname, lastname, username, email, phone, mobile, fax, address, suburb, state, country, postcode, is_deleted FROM dtm_user WHERE id = :id LIMIT 1",
      { id },
    );
    return rows[0] || null;
  },

  /** Old myAdmin's country list, in its own order. */
  async countries() {
    return select("SELECT id, country_name FROM dtm_country ORDER BY id");
  },

  async countryExists(id) {
    const rows = await select("SELECT id FROM dtm_country WHERE id = :id LIMIT 1", { id });
    return rows.length > 0;
  },

  /** dtm_user's real column sizes in the database this server is connected to (read-only). */
  async columns() {
    return select(
      "SELECT COLUMN_NAME AS name, DATA_TYPE AS type, CHARACTER_MAXIMUM_LENGTH AS max FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'dtm_user' AND COLUMN_NAME IN (:names)",
      { names: [...SIZED] },
    );
  },

  async update(id, fields) {
    const keys = Object.keys(fields).filter((k) => WRITABLE.includes(k));
    if (!keys.length) return 0;
    const [, meta] = await sequelize.query(`UPDATE dtm_user SET ${keys.map((k) => `\`${k}\` = :${k}`).join(", ")} WHERE id = :id`, {
      replacements: { ...Object.fromEntries(keys.map((k) => [k, fields[k]])), id },
    });
    return meta && typeof meta.affectedRows === "number" ? meta.affectedRows : 1;
  },
};

module.exports = { queries, WRITABLE, SIZED };
