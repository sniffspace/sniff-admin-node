const { mock } = require("node:test");
const models = require("../src/models");

/**
 * Stubs only the two existing tables used for shared registration state.
 * @returns {object} Table fixtures and the SQL handler for the configuration namespace.
 */
function storage() {
  const store = { sessions: [], settings: [] };
  mock.method(models.OtpSession, "findOne", async ({ where }) => store.sessions.find(row => row.email === where.email));
  mock.method(models.OtpSession, "create", async fields => {
    const row = { id: store.sessions.length + 1, ...fields };
    store.sessions.push(row);
    return row;
  });
  mock.method(models.OtpSession, "update", async (fields, { where }) => {
    const row = store.sessions.find(record => record.id === where.id && record.email === where.email);
    if (!row) return [0];
    Object.assign(row, fields);
    return [1];
  });
  const configuration = async (sql, opts) => {
    const { key, value } = opts.replacements;
    if (opts.transaction || !key.startsWith("admin.reg.v1.")) throw new Error("Unexpected configuration query.");
    const row = store.settings.find(record => record.config_key === key);
    if (/^SELECT/.test(sql)) return [row ? [row] : []];
    if (!/^INSERT INTO dtm_configuration/.test(sql)) throw new Error("Unexpected configuration write.");
    if (row) row.config_value = value;
    else store.settings.push({ id: 1, config_key: key, config_value: value });
    return [1, { affectedRows: 1 }];
  };
  return { ...store, configuration };
}

module.exports = { storage };
