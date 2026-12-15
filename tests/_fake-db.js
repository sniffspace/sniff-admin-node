// An in-memory stand-in for the models a test touches. It implements only the
// Sequelize calls this service makes (findByPk, findAll, create, update) with
// equality / IN / IS NULL matching, and is as strict as the real tables where
// it matters: update returns the affected-row count, so a conditional update
// (claim a code once) behaves exactly as it does on MySQL.
const models = require("../src/models");

const matches = (row, where = {}) =>
  Object.entries(where).every(([key, value]) => {
    if (Array.isArray(value)) return value.map(String).includes(String(row[key]));
    if (value === null) return row[key] === null || row[key] === undefined;
    return String(row[key]) === String(value);
  });

const wrap = (row) => (row ? { ...row } : null);

function install(seed = {}) {
  const tables = {};
  const originals = {};
  const ids = {};
  const realTx = models.tx.run;
  models.tx.run = async (work) => {
    // All-or-nothing like MySQL: snapshot, run, roll back on a throw.
    const snapshot = JSON.parse(JSON.stringify(tables));
    try {
      return await work({ fake: true });
    } catch (error) {
      for (const key of Object.keys(tables)) tables[key].splice(0, tables[key].length, ...snapshot[key]);
      throw error;
    }
  };
  const realNextRoleId = models.sequence.nextRoleId;
  models.sequence.nextRoleId = async () => tables.Roll.reduce((m, r) => Math.max(m, Number(r.id) || 0), 0) + 1;
  for (const name of Object.keys(models)) {
    if (name === "tx" || name === "sequence") continue;
    tables[name] = (seed[name] || []).map((r) => ({ ...r }));
    ids[name] = tables[name].reduce((m, r) => Math.max(m, Number(r.id) || 0), 0);
    const Model = models[name];
    originals[name] = {
      findByPk: Model.findByPk,
      findAll: Model.findAll,
      findOne: Model.findOne,
      count: Model.count,
      create: Model.create,
      bulkCreate: Model.bulkCreate,
      update: Model.update,
      destroy: Model.destroy,
    };
    Model.findOne = async ({ where } = {}) => wrap(tables[name].find((r) => matches(r, where)));
    Model.count = async ({ where, group } = {}) => {
      const rows = tables[name].filter(r => matches(r, where));
      if (!group) return rows.length;
      const [field] = group;
      const counts = new Map();
      for (const row of rows) counts.set(row[field], (counts.get(row[field]) || 0) + 1);
      return [...counts].map(([value, count]) => ({ [field]: value, count }));
    };
    Model.bulkCreate = async (rows) => {
      const out = [];
      for (const values of rows) {
        const row = { ...values };
        if (name !== "RollAction") row.id = ++ids[name];
        tables[name].push(row);
        out.push(wrap(row));
      }
      return out;
    };
    Model.destroy = async ({ where } = {}) => {
      const before = tables[name].length;
      const kept = tables[name].filter((r) => !matches(r, where));
      tables[name].splice(0, tables[name].length, ...kept);
      return before - kept.length;
    };
    Model.findByPk = async (id) => wrap(tables[name].find((r) => String(r.id) === String(id)));
    Model.findAll = async ({ where } = {}) => tables[name].filter((r) => matches(r, where)).map(wrap);
    // As strict as MySQL: a table whose id is not auto-increment refuses a row without one.
    const autoId = !Model.rawAttributes.id || Model.rawAttributes.id.autoIncrement === true;
    Model.create = async (values) => {
      if (!autoId && (values.id === undefined || values.id === null)) throw new Error(`Column 'id' cannot be null (${Model.tableName})`);
      if (values.id !== undefined && tables[name].some((r) => String(r.id) === String(values.id))) throw new Error(`Duplicate entry '${values.id}' for key PRIMARY (${Model.tableName})`);
      const row = { id: ++ids[name], ...values };
      ids[name] = Math.max(ids[name], Number(row.id) || 0);
      tables[name].push(row);
      return wrap(row);
    };
    Model.update = async (values, { where } = {}) => {
      let count = 0;
      for (const row of tables[name]) {
        if (matches(row, where)) {
          Object.assign(row, values);
          count += 1;
        }
      }
      return [count];
    };
  }
  return {
    tables,
    restore() {
      models.tx.run = realTx;
      models.sequence.nextRoleId = realNextRoleId;
      for (const [name, fns] of Object.entries(originals)) Object.assign(models[name], fns);
    },
  };
}

module.exports = { install };
