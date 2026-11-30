// A MySQL named lock (GET_LOCK) around a piece of work - the same locks the app
// takes, by the same names, so an admin change and an app change to the same
// record wait for each other instead of both writing.
//
// The lock lives on its own connection (a transaction that only holds it), so
// the work inside can run its own transactions. If the lock cannot be had in
// time the work is NOT run and the caller gets a 409 answer to show.
const { sequelize } = require("../bootstrap/database");

const busy = (message) => ({ status: "0", code: 409, type: "busy", message, data: null });

const withNamedLock = async (lockKey, busyMessage, work, { timeoutSeconds = 10 } = {}) => {
  const lockTx = await sequelize.transaction();
  let held = false;
  try {
    const [[row]] = await sequelize.query("SELECT GET_LOCK(:lockKey, :timeoutSeconds) AS got", { replacements: { lockKey, timeoutSeconds }, transaction: lockTx });
    held = Number(row && row.got) === 1;
    if (!held) return busy(busyMessage);
    return await work();
  } finally {
    if (held) await sequelize.query("SELECT RELEASE_LOCK(:lockKey)", { replacements: { lockKey }, transaction: lockTx }).catch(() => {});
    await lockTx.commit().catch(() => {});
  }
};

/**
 * Several named locks held together, taken in the order given and released in
 * reverse - the app's withRequiredNamedLocks. Callers pass them in the app's own
 * order (a booking's family lock first, then its money locks sorted), so an
 * admin action and an app action on the same booking can never wait on each
 * other in opposite orders. If any lock cannot be had, nothing runs.
 *
 * `work` receives the lock connection; locks taken later in the same action pass
 * it back as `on`, so one action holds ONE lock connection however many locks it
 * needs (two lock connections plus the work's own could empty the pool when a
 * few admins cancel at once, each waiting for a connection another one holds).
 */
const withNamedLocks = async (lockKeys, busyMessage, work, { timeoutSeconds = 10, on = null } = {}) => {
  const keys = [...new Set(lockKeys.map(String).filter(Boolean))];
  const lockTx = on || (await sequelize.transaction());
  const held = [];
  try {
    for (const lockKey of keys) {
      const [[row]] = await sequelize.query("SELECT GET_LOCK(:lockKey, :timeoutSeconds) AS got", { replacements: { lockKey, timeoutSeconds }, transaction: lockTx });
      if (Number(row && row.got) !== 1) return busy(busyMessage);
      held.push(lockKey);
    }
    return await work(lockTx);
  } finally {
    for (const lockKey of [...held].reverse()) {
      await sequelize.query("SELECT RELEASE_LOCK(:lockKey)", { replacements: { lockKey }, transaction: lockTx }).catch(() => {});
    }
    if (!on) await lockTx.commit().catch(() => {});
  }
};

module.exports = { withNamedLock, withNamedLocks };
