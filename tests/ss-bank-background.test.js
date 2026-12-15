const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const request = require("supertest");
const app = require("../src/bootstrap/app");
const session = require("../src/modules/auth/auth.session");
const sync = require("../src/modules/finance/finance.provider-sync");
const logs = require("../src/helpers/log.helper");
const endpoint = "/api/transactions/ss-bank/sync";

/**
 * Simulates a large indexed queue without a database, child process or payment connection.
 *
 * @param {number} size - Number of wallet visits to handle.
 * @returns {object} The dependencies and observed bounds for this queue.
 */
function backlog(size) {
  let left = size;
  const calls = { lock: 0, release: 0, delay: 0, peak: 0, selects: 0 };
  const query = async (sql, values = []) => {
    if (sql.includes("GET_LOCK(")) { calls.lock++; return [{ got: 1 }]; }
    if (sql.includes("RELEASE_LOCK(")) { calls.release++; return [{ released: 1 }]; }
    if (sql.includes("idx_ss_sync_queue")) {
      assert.doesNotMatch(sql, /COUNT|OFFSET/);
      assert.ok(values[0] <= 26);
      calls.selects++;
      if (sql.includes("'retry'")) return [];
      return Array.from({ length: Math.min(left, values[0]) }, (_, i) => ({ id: sql.includes("DESC") ? left - i : i + 1 }));
    }
    calls.peak = Math.max(calls.peak, values.length);
    if (/^SELECT/.test(sql)) return values.map(id => ({ id, payment_method: "2", is_deleted: 0 }));
    assert.match(sql, /ss_sync_status = 'skipped'/);
    left -= values.length;
    return { affectedRows: values.length };
  };
  return { calls, dependencies: { available: async () => true, session: work => work(query),
    readSettlement: async () => assert.fail("Wallet visits cannot contact a provider"),
    wait: async ms => { assert.ok(ms >= 1000); calls.delay++; } } };
}

test("a million-row queue takes one lock and only advances in small, paced batches", async () => {
  const { dependencies, calls } = backlog(1000000);
  let checked = 0;
  const result = await sync.runQueue({ actor: { id: 16 }, progress: counters => { checked = counters.examined; },
    stopping: () => checked >= 125 }, dependencies);
  assert.equal(result.status, "paused");
  assert.equal(checked, 125);
  assert.deepEqual(calls, { lock: 1, release: 1, delay: 4, peak: 25, selects: 15 });
});

test("a final partial batch drains, with no extra provider or full-count calls", async () => {
  const { dependencies, calls } = backlog(70);
  const result = await sync.runQueue({ actor: { id: 16 } }, dependencies);
  assert.equal(result.status, "complete");
  assert.equal(result.examined, 70);
  assert.equal(result.skipped, 70);
  assert.equal(calls.delay, 2);
  assert.equal(calls.release, 1);
});

test("a throttled provider stops the worker, releases the lock and leaves the rest queued", async () => {
  const { dependencies, calls } = backlog(1000000);
  const useSession = dependencies.session;
  dependencies.session = work => useSession(query => work(async (sql, values) => {
    if (sql.startsWith("SELECT") && sql.includes("b.payment_status")) return values.map(id => ({
      id, payment_method: "1", paid_from_other: "10.00", payment_status: "1", booking_status: "4",
    }));
    if (sql.includes("SET ss_provider")) return { affectedRows: 1 };
    return query(sql, values);
  }));
  dependencies.readSettlement = async () => ({ status: "retry", code: "provider_busy", response: { http_status: 429 } });
  const result = await sync.runQueue({ actor: { id: 16 } }, dependencies);
  assert.equal(result.status, "paused");
  assert.equal(result.examined, 1);
  assert.equal(result.retry, 1);
  assert.equal(calls.release, 1);
  assert.equal(calls.delay, 0);
});

test("background routes guard access, deduplicate starts and expose only safe progress while running", async t => {
  const jobs = require("../src/modules/finance/finance.sync-job");
  let permissions = ["finance.view"];
  t.mock.method(session, "resolveSession", async () => ({
    ok: true, admin: { id: 9, permissions }, user: { id: 9 }, authId: 99,
  }));
  t.mock.method(logs, "writeActivity", async () => true);
  t.mock.method(sync, "availability", async () => true);
  t.mock.method(sync, "isBusy", async () => false);
  const worker = new EventEmitter();
  worker.postMessage = t.mock.fn();
  const launch = t.mock.method(jobs, "launch", () => worker);
  const start = () => request(app).post(endpoint + "/start").set("Authorization", "Bearer test");
  const stop = id => request(app).post(endpoint + "/stop").set("Authorization", "Bearer test").send({ job_id: id });
  const status = () => request(app).get(endpoint + "/status").set("Authorization", "Bearer test");
  await request(app).get(endpoint + "/status").expect(401);
  await start().send({}).expect(403);
  permissions = ["finance.view", "finance.adjust"];
  await start().send({ limit: 1000000 }).expect(400);
  await start().query({ apply: 1 }).send({}).expect(400);
  const { body } = await start().send({}).expect(202);
  const id = body.data.job_id;
  assert.equal(body.data.state, "running");
  assert.equal((await start().send({}).expect(202)).body.data.job_id, id);
  assert.equal(launch.mock.callCount(), 1);
  worker.emit("message", { status: "running", examined: 5, synced: 3, skipped: 2, retry: 0, stale: 0, review: 0, secret: "unsafe" });
  const result = await status().expect(200);
  assert.equal(result.body.data.synced, 3);
  assert.doesNotMatch(result.text, /unsafe|secret/);
  await stop("not-an-id").expect(400);
  await stop(require("node:crypto").randomUUID()).expect(409);
  await stop(id).expect(202);
  assert.equal(worker.postMessage.mock.callCount(), 1);
  worker.emit("message", { status: "paused", examined: 5, synced: 3, skipped: 2, retry: 0, stale: 0, review: 0 });
  worker.emit("exit", 0);
  assert.equal((await status().expect(200)).body.data.state, "paused");
});

test("idle status coalesces duplicate polls, handles an external lock and recovers from a failed read", async t => {
  const { sequelize } = require("../src/bootstrap/database");
  const jobs = require("../src/modules/finance/finance.sync-job");
  const sql = t.mock.method(sequelize, "query", async statement => {
    assert.match(statement, /IS_USED_LOCK/);
    assert.doesNotMatch(statement, /dtm_booking/);
    return [[{ lock_owner: 36 }]];
  });
  const states = await Promise.all(Array.from({ length: 16 }, () => jobs.status()));
  assert.equal(sql.mock.callCount(), 1);
  assert.ok(states.every(job => job.state === "external"));
  sql.mock.mockImplementation(async () => { throw new Error("Temporary failure"); });
  await assert.rejects(jobs.status());
  sql.mock.mockImplementation(async () => [[{ lock_owner: null }]]);
  assert.notEqual((await jobs.status()).state, "external");
});

test("the ledger carries progress without starting a worker and stays readable if polling fails", async t => {
  const bank = require("../src/modules/finance/finance.ss-bank");
  const jobs = require("../src/modules/finance/finance.sync-job");
  const requestLedger = () => request(app).get("/api/transactions/ss-bank").set("Authorization", "Bearer test");
  t.mock.method(session, "resolveSession", async () => ({
    ok: true, admin: { id: 9, permissions: ["finance.view"] }, user: { id: 9 }, authId: 99,
  }));
  t.mock.method(logs, "writeActivity", async () => true);
  t.mock.method(bank, "ledger", async () => ({ year: 2026, sync_available: true, sync_background: true }));
  const status = t.mock.method(jobs, "status", async () => ({ state: "external" }));
  const start = t.mock.method(jobs, "start", () => assert.fail("A read must never start a worker"));
  assert.equal((await requestLedger().expect(200)).body.data.sync_job.state, "external");
  status.mock.mockImplementation(async () => { throw new Error("Internal connection information"); });
  assert.equal((await requestLedger().expect(200)).body.data.sync_job, null);
  const unavailable = await request(app).get(endpoint + "/status").set("Authorization", "Bearer test").expect(503);
  assert.doesNotMatch(unavailable.text, /Internal connection/);
  assert.equal(start.mock.callCount(), 0);
});
