const { parentPort, workerData } = require("node:worker_threads");

/**
 * Runs the scheduled settlement logic in a dedicated thread with its own one-connection pool.
 *
 * @returns {Promise<void>} Resolves after the lock and connection have been released.
 */
async function work() {
  process.env.DB_POOL_MAX = "1";
  process.env.DB_POOL_MIN = "0";
  const database = require("../../bootstrap/database");
  const { runQueue } = require("./finance.provider-sync");
  let stop = false;
  parentPort.on("message", command => { if (command === "stop") stop = true; });
  try {
    const report = await runQueue({
      actor: { id: workerData.actorId },
      progress: counts => parentPort.postMessage(counts),
      stopping: () => stop,
    });
    parentPort.postMessage(report);
  } finally {
    parentPort.close();
    await database.close();
  }
}

if (parentPort && workerData?.actorId) {
  work().catch(() => { process.exitCode = 1; });
}
