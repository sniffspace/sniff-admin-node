// Who counts as a customer, and who is "not deleted" - ONE rule for every query
// in the admin, copied from the new app so the two never disagree:
//
//   customer     the app's isFrontLoginRole (sniff-node loginRole.helper): a role
//                whose access_level is 'front', OR no role at all (roll_id 0 /
//                NULL). Accounts the app created without a role are customers too
//                - 14 of them on staging, including real hosts.
//   not deleted  only an explicit '1' is deleted; a few real accounts hold an
//                empty is_deleted and they are live (memory: delete-account).
//
// The customer roles come from the tiny dtm_rolls table and are kept for a
// minute. Filtering on u.roll_id IN (...) instead of JOINing dtm_rolls matters at
// scale: with the join MySQL hashed the whole id range on every page and export
// chunk; without it, it walks the primary key and stops at the LIMIT.
const { sequelize } = require("../bootstrap/database");

let frontRolls = { ids: null, at: 0 };

const customerRollIds = async () => {
  if (frontRolls.ids && Date.now() - frontRolls.at < 60000) return frontRolls.ids;
  const [rows] = await sequelize.query("SELECT id FROM dtm_rolls WHERE access_level = 'front'");
  frontRolls = { ids: rows.map((r) => Number(r.id)), at: Date.now() };
  return frontRolls.ids;
};

const forgetRolls = () => {
  frontRolls = { ids: null, at: 0 };
};

/**
 * SQL for "this row is a customer", with its replacement.
 * @param {string} alias   table alias of dtm_user
 * @param {number[]} rollIds  from customerRollIds()
 */
const customerSql = (alias, rollIds) => {
  const noRole = `${alias}.roll_id = 0 OR ${alias}.roll_id IS NULL`;
  if (!rollIds || !rollIds.length) return { sql: `(${noRole})`, replacements: {} };
  return { sql: `(${alias}.roll_id IN (:customerRolls) OR ${noRole})`, replacements: { customerRolls: rollIds } };
};

/** SQL for "not deleted". */
const notDeletedSql = (alias) => `(${alias}.is_deleted <> '1' OR ${alias}.is_deleted IS NULL)`;

/** The same rule for a row already read: access_level of its role (null when it has none). */
const isCustomerRow = (row) => {
  if (!row) return false;
  const roll = row.roll_id === null || row.roll_id === undefined ? 0 : Number(row.roll_id);
  return roll === 0 || row.access_level === "front";
};

module.exports = { customerRollIds, forgetRolls, customerSql, notDeletedSql, isCustomerRow };
