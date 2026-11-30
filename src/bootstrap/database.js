// The one Sequelize instance. Options mirror sniff-node (same database, same
// server): UTC in the connection - every stored datetime is read and written
// as-is and converted for display by the caller that knows the right clock.
//
// This service NEVER calls sync(): the schema belongs to the reviewed SQL the
// owner runs. Models here describe existing dtm_* tables, nothing more.
const { Sequelize, Model } = require("sequelize");
const { positiveInt } = require("../config/env");

Model.sync = async function noopSync() {
  return this;
};

const sequelize = new Sequelize(process.env.DB_NAME, process.env.DB_USER, process.env.DB_PASS, {
  host: process.env.DB_HOST,
  port: positiveInt(process.env.DB_PORT, 3306),
  dialect: "mysql",
  logging: false,
  timezone: "+00:00",
  define: { timestamps: false, freezeTableName: true },
  pool: {
    max: positiveInt(process.env.DB_POOL_MAX, 10),
    min: Number(process.env.DB_POOL_MIN) >= 0 ? Number(process.env.DB_POOL_MIN) : 0,
    acquire: positiveInt(process.env.DB_POOL_ACQUIRE_MS, 20000),
    idle: positiveInt(process.env.DB_POOL_IDLE_MS, 10000),
  },
});

/*
 * Sequelize 6 writes a JavaScript date given as a raw-query replacement in the
 * MACHINE's time zone (injectReplacements passes no zone), not the connection's
 * "+00:00": on a machine five and a half hours ahead of UTC a booking dated
 * 2026-12-01 00:00 went back into a wallet row as 05:30 (BUG-2811). Every date
 * replacement is turned into its UTC text here, once, so a date read from a row
 * is written back exactly as it was read, whatever the server's own zone.
 */
const utcText = (value) => {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? value : value.toISOString().slice(0, 19).replace("T", " ");
  return Array.isArray(value) ? value.map(utcText) : value;
};
const utcReplacements = (replacements) => {
  if (!replacements || typeof replacements !== "object") return replacements;
  if (Array.isArray(replacements)) return replacements.map(utcText);
  return Object.fromEntries(Object.entries(replacements).map(([key, value]) => [key, utcText(value)]));
};
sequelize.query = (sql, options) => Sequelize.prototype.query.call(sequelize, sql, options && options.replacements ? { ...options, replacements: utcReplacements(options.replacements) } : options);

const connectDB = async () => {
  await sequelize.authenticate();
};

// The health check's one question. Exported as a property on purpose: tests
// replace `database.ping` instead of opening a connection.
const database = {
  sequelize,
  utcReplacements,
  connectDB,
  ping: async () => {
    await sequelize.query("SELECT 1");
  },
  close: () => sequelize.close(),
};

module.exports = database;
