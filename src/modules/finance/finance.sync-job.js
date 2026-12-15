const { Worker } = require("node:worker_threads");
const { randomUUID } = require("node:crypto");
const sync = require("./finance.provider-sync");
const activity = require("../../helpers/log.helper");
const { ok, fail } = require("./finance.helper");

const totals = { examined: 0, synced: 0, skipped: 0, stale: 0, review: 0, retry: 0 };
const idle = { job_id: null, state: "idle", reason: null, ...totals };
let snapshot = idle;
let active = null;
let starting = null;
let checking = null;

/**
 * Isolates the long-running queue from the HTTP pool and accepts only the authenticated actor ID.
 *
 * @param {number} actorId - Administrator from the trusted session.
 * @returns {Worker} A single background worker with no client-controlled options.
 */
function launch(actorId) {
  if (process.env.NODE_ENV === "test" || process.env.OFFLINE_QC === "1") throw new Error("Offline checks require a stub worker.");
  return new Worker(require.resolve("./finance.sync-worker"), { workerData: { actorId } });
}

/**
 * Audits only state transitions. Individual booking responses stay on their own records.
 *
 * @param {object} user - Administrator supplied by the authenticated request.
 * @returns {void}
 */
function audit(user) {
  void activity.writeActivity({ user, logType: "SS Bank sync", newData: snapshot,
    description: `Background sync ${snapshot.state}. Checked ${snapshot.examined} bookings.` }).catch(() => {});
}

/**
 * Reports a job on another API instance without opening the ledger or scanning the queue.
 *
 * @returns {Promise<object>} The last local progress, or a non-identifying busy state.
 */
async function status() {
  if (active) return snapshot;
  if (!checking) checking = sync.isBusy().finally(() => { checking = null; });
  const remote = await checking;
  return !active && remote ? { ...idle, state: "external" } : snapshot;
}

/**
 * Validates a progress message before publishing any counters to the browser or the audit log.
 *
 * @param {object} message - Aggregate worker progress.
 * @returns {boolean} Whether all outcomes are consistent and monotonic.
 */
function valid(message) {
  const fields = Object.keys(totals);
  return ["running", "complete", "paused", "busy", "unavailable"].includes(message?.status)
    && fields.every(key => Number.isSafeInteger(message[key]) && message[key] >= snapshot[key])
    && fields.slice(1).reduce((sum, key) => sum + message[key], 0) === message.examined;
}

/**
 * Schedules one worker. The database lock is authoritative across machines and scheduled runs.
 *
 * @param {object} actor - Authenticated administrator.
 * @returns {Promise<object>} Initial job state or a controlled failure.
 */
async function schedule(actor) {
  if (!await sync.availability()) return fail(503, "ss_bank_unavailable", "The SS Bank database update is required.");
  if (await sync.isBusy()) return ok("A sync is already running.", "ss_bank_job", { ...idle, state: "external" });
  const worker = jobs.launch(actor.id);
  active = worker;
  snapshot = { ...idle, job_id: randomUUID(), state: "running" };
  const user = { id: actor.user.id, firstname: actor.user.firstname, lastname: actor.user.lastname };
  audit(user);
  let final = false;
  const failed = () => {
    if (active !== worker || final) return;
    final = true;
    snapshot = { ...snapshot, state: "failed", reason: "interrupted" };
    audit(user);
  };
  worker.on("message", message => {
    if (active !== worker || final) return;
    if (!valid(message)) {
      worker.postMessage("stop");
      failed();
      return;
    }
    const state = message.status === "running" && snapshot.state === "stopping" ? "stopping"
      : message.status === "busy" ? "external" : message.status === "unavailable" ? "failed" : message.status;
    const reason = ["provider", "changed"].includes(message.reason) ? message.reason : null;
    if (message.synced > snapshot.synced) sync.invalidate();
    const counts = Object.fromEntries(Object.keys(totals).map(key => [key, message[key]]));
    snapshot = { job_id: snapshot.job_id, state, reason, ...counts };
    if (message.status !== "running") { final = true; audit(user); }
  });
  worker.once("error", failed);
  worker.once("exit", () => {
    failed();
    if (active === worker) {
      active = null;
      if (snapshot.state === "external") snapshot = idle;
    }
  });
  return ok("Sync started in the background.", "ss_bank_job", snapshot);
}

/**
 * Coalesces concurrent clicks, including those arriving during schema checks.
 *
 * @param {object} actor - Authenticated administrator.
 * @returns {Promise<object>} The existing or newly accepted job.
 */
async function start(actor) {
  if (active) return ok("Sync is already running.", "ss_bank_job", snapshot);
  if (!starting) starting = schedule(actor).finally(() => { starting = null; });
  return starting;
}

/**
 * Requests a clean stop only for the job that the administrator actually saw.
 *
 * @param {string} id - Job UUID supplied by the current status response.
 * @param {object} actor - Administrator requesting the stop.
 * @returns {object} State change or stale control conflict.
 */
function stop(id, actor) {
  if (!active || snapshot.job_id !== id || !["running", "stopping"].includes(snapshot.state)) {
    return fail(409, "ss_bank_job_changed", "This sync is no longer running here. Refresh to check the latest progress.");
  }
  if (snapshot.state !== "stopping") {
    active.postMessage("stop");
    snapshot = { ...snapshot, state: "stopping" };
    audit(actor.user);
  }
  return ok("Sync will stop after the current batch.", "ss_bank_job", snapshot);
}

const jobs = { launch, status, start, stop };
module.exports = jobs;
