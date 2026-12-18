const { test, beforeEach, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const { sequelize } = require("../src/bootstrap/database");
const models = require("../src/models");
const locks = require("../src/helpers/lock.helper");
const log = require("../src/helpers/log.helper");
const laravel = require("../src/services/laravel.service");
const { identity } = require("../src/services/identity.service");
const actor = { id: 61, authId: 72, permissions: ["customers.view", "customers.create", "admins.view", "admins.edit"], user: { id: 61 } };
const admin = { kind: "admin", authoriseRole: async () => null };
const customer = { kind: "customer", columns: { user_type: "2", state: "NSW", newsletter_subscribe: 0 } };
const form = { firstname: "Kit", lastname: "Rogers", mobile: "0412323698", email: "user@example.test" };
const staff = { ...form, roll_id: 8, password: "Strong-Sample-Password-123" };
let code, id, attempts, issued, lost, failed, local, inserts, store, time, calls, operatorLogs;
let verification;

/**
 * Starts an independent provisioning module with no shared JavaScript challenge cache.
 * @returns {object} Service for the next worker.
 */
function nextWorker() {
  for (const key of Object.keys(require.cache)) {
    if (key.endsWith("account-provisioning.service.js") || key.endsWith("provisioning-state.js")) delete require.cache[key];
  }
  const service = require("../src/services/account-provisioning.service");
  mock.method(service.delivery, "send", async (_email, value) => { code = value; issued++; return true; });
  return service;
}

/**
 * Submits a new code for a specific signed-in administrator.
 * @param {object} service - Isolated worker.
 * @param {object} [session] - Admin requesting verification.
 * @returns {Promise<object>} Synthetic admin form with the latest proof.
 */
async function request(service, session = actor) {
  const result = await service.requestVerification(form.email, session, "admin");
  assert.equal(result.code, 200);
  return { ...staff, verification_code: code, challenge_id: result.data.challenge_id };
}

beforeEach(() => {
  id = attempts = issued = 0;
  verification = null;
  local = lost = failed = false;
  inserts = [];
  calls = [];
  operatorLogs = [];
  time = Date.now();
  mock.method(Date, "now", () => time);
  const pending = new Map();
  mock.method(locks, "withNamedLocks", async (keys, _message, work) => {
    const task = Promise.all(keys.map(key => pending.get(key))).then(() => work());
    for (const key of keys) pending.set(key, task.catch(() => null));
    return task;
  });
  store = require("./provisioning-store.fixture").storage();
  mock.method(models.User, "findByPk", async key => local && Number(key) === id ? { id } : null);
  mock.method(models.Roll, "findOne", async () => ({ id: 6 }));
  mock.method(identity, "mobileOwners", async (_variants, omitted) => ({ ok: true, ids: id && id !== omitted ? [id] : [] }));
  mock.method(models.tx, "run", async work => {
    const result = await work({ LOCK: { UPDATE: "UPDATE" } });
    if (failed) throw new Error("Simulated interrupted commit");
    if (result.status === "1") local = true;
    return result;
  });
  mock.method(sequelize.getQueryInterface(), "bulkInsert", async (_name, [row]) => {
    inserts.push(row);
    return row.id || 660 + inserts.length;
  });
  mock.method(sequelize, "query", async (sql, opts) => {
    if (sql.includes("dtm_configuration")) return store.configuration(sql, opts);
    if (/^SELECT/.test(sql)) return [[]];
    assert.match(sql, /^UPDATE dtm_user SET accountid/);
    return [1];
  });
  mock.method(log, "writeActivity", async event => operatorLogs.push(event));
  mock.method(laravel.client, "postForm", async (path, input) => {
    calls.push(path);
    let body;
    if (path === "/api/reactexistmail") {
      body = id ? { status: "1", flag: "exist", data: { email: form.email, userid: id, lastname: form.lastname, mobile: form.mobile } }
        : { status: "0", flag: "not", message: "Email not found" };
    } else if (path === "/api/register") {
      attempts++;
      id = input.userid;
      if (lost) return { ok: false, reason: "network" };
      body = { status: "success", data: { email: form.email } };
    } else if (path === "/api/updateEmailVerification") {
      body = { status: "1" };
    } else if (path === "/api/checkemail") {
      body = { status: "1", flag: "exist", data: verification || { id: String(id), emailverification: "1" } };
    } else throw new Error("Unexpected remote call");
    return { ok: true, httpStatus: 200, body };
  });
});
afterEach(() => { mock.restoreAll(); });

test("a restart preserves the session code, cooldown and single use across simultaneous workers", async () => {
  const details = await request(nextWorker());
  const another = nextWorker();
  assert.equal((await another.requestVerification(form.email, actor, "admin")).code, 429);
  assert.equal(issued, 1);
  for (const sensitive of [form.email, details.challenge_id, details.verification_code, staff.password]) {
    assert.equal(JSON.stringify(store).includes(sensitive), false);
  }
  const responses = await Promise.all([another, nextWorker()].map(worker => worker.provisionAccount(details, actor, admin)));
  assert.deepEqual(responses.map(result => result.code).sort(), [201, 422]);
  assert.equal(attempts, 1);
});

test("a different session cannot claim a code and five errors shared across workers exhaust it", async () => {
  const details = await request(nextWorker());
  assert.equal((await nextWorker().provisionAccount(details, { ...actor, authId: 22 }, admin)).code, 422);
  for (let n = 1; n <= 5; n++) {
    const answer = await nextWorker().provisionAccount({ ...details, verification_code: "000000" }, actor, admin);
    assert.equal(answer.data.field, n === 5 ? "challenge_id" : "verification_code");
  }
  assert.equal((await nextWorker().provisionAccount(details, actor, admin)).code, 422);
  assert.equal(attempts, 0);
});

test("a lost successful remote response recovers only the same customer's original registration", async () => {
  lost = true;
  const error = await nextWorker().provisionAccount(form, actor, customer);
  assert.equal(error.code, 503);
  assert.equal(error.type, "registration_pending");
  assert.equal(local, false);
  lost = false;
  assert.equal((await nextWorker().provisionAccount({ ...form, mobile: "0411111111" }, actor, customer)).code, 409);
  assert.equal((await nextWorker().provisionAccount(form, { ...actor, id: 32 }, customer)).code, 409);
  const result = await nextWorker().provisionAccount(form, { ...actor, authId: 89 }, customer);
  assert.equal(result.code, 201);
  assert.equal(result.data.id, 661);
  assert.equal(inserts[1].id, 661);
  assert.equal(attempts, 1);
  assert.equal((await nextWorker().provisionAccount(form, actor, customer)).code, 409);
  assert.equal(inserts.length, 2);
});

test("an interrupted admin commit needs a fresh proof and exact role and password on recovery", async () => {
  const service = nextWorker();
  const one = await request(service);
  failed = true;
  assert.equal((await service.provisionAccount(one, actor, admin)).code, 503);
  assert.equal(local, false);
  assert.equal((await nextWorker().provisionAccount(one, actor, admin)).code, 422);
  assert.equal((await nextWorker().requestVerification(form.email, { ...actor, id: 133 }, "admin")).code, 409);
  failed = false;
  for (const fields of [{ roll_id: 9 }, { password: "Alternate-Password-234" }]) {
    time += 61000;
    const entry = await request(nextWorker());
    assert.equal((await nextWorker().provisionAccount({ ...entry, ...fields }, actor, admin)).code, 409);
  }
  time += 61000;
  const newSession = { ...actor, authId: 91 };
  const verified = await request(nextWorker(), newSession);
  const result = await nextWorker().provisionAccount(verified, newSession, admin);
  assert.equal(result.code, 201);
  assert.equal(result.data.id, 661);
  assert.equal(attempts, 1);
  assert.equal(calls.filter(path => path === "/api/updateEmailVerification").length, 2);
  for (const secret of [one.email, one.password, one.challenge_id, one.lastname]) {
    assert.equal(JSON.stringify([operatorLogs, store]).includes(secret), false);
  }
});

test("a remote record without a matching receipt cannot be adopted", async () => {
  id = 661;
  assert.equal((await nextWorker().provisionAccount(form, actor, customer)).code, 409);
  assert.equal((await nextWorker().requestVerification(form.email, actor, "admin")).code, 409);
  assert.equal(attempts, 0);
  assert.equal(inserts.length, 0);
});

test("a stale or malformed proof cannot be consumed after a replacement or expiry", async () => {
  const original = await request(nextWorker());
  time += 59999;
  assert.equal((await nextWorker().requestVerification(form.email, actor, "admin")).code, 429);
  time++;
  const latest = await request(nextWorker());
  assert.equal((await nextWorker().provisionAccount(original, actor, admin)).code, 422);
  time += 600000;
  assert.equal((await nextWorker().provisionAccount(latest, actor, admin)).code, 422);
  assert.equal(attempts, 0);
});

test("a failed resend leaves the previous unexpired proof usable", async () => {
  const original = await request(nextWorker());
  time += 60001;
  const worker = nextWorker();
  worker.delivery.send.mock.mockImplementation(async () => false);
  assert.equal((await worker.requestVerification(form.email, actor, "admin")).code, 503);
  assert.equal((await nextWorker().provisionAccount(original, actor, admin)).code, 201);
});

test("a stale session secret cannot authorise old codes or prevent a fresh code", async () => {
  const original = await request(nextWorker());
  const previous = process.env.ADMIN_SESSION_SECRET;
  try {
    process.env.ADMIN_SESSION_SECRET = previous + "-rolled-for-test";
    assert.equal((await nextWorker().provisionAccount(original, actor, admin)).code, 422);
    const current = await request(nextWorker());
    assert.equal((await nextWorker().provisionAccount(current, actor, admin)).code, 201);
  } finally {
    process.env.ADMIN_SESSION_SECRET = previous;
  }
});

test("changed verification state cannot be accepted by a different worker", async () => {
  const original = await request(nextWorker());
  store.sessions[0].logs = store.sessions[0].logs.replace('"remaining":5', '"remaining":6');
  assert.equal((await nextWorker().provisionAccount(original, actor, admin)).code, 503);
  assert.equal(attempts, 0);
});

test("the issuing operator's limit spans sessions, addresses and processes", async () => {
  for (let n = 0; n <= 20; n++) {
    const session = { ...actor, authId: actor.authId + n };
    const result = await nextWorker().requestVerification("admin" + n + "@example.test", session, "admin");
    assert.equal(result.code, n === 20 ? 429 : 200);
  }
  assert.equal(issued, 20);
});

test("changing the pending id or losing the local slot stops recovery, never overwriting an account", async () => {
  failed = true;
  assert.equal((await nextWorker().provisionAccount(form, actor, customer)).code, 503);
  failed = false;
  local = true;
  const original = store.settings[0].config_value;
  const value = JSON.parse(original);
  value.entries[0].id++;
  store.settings[0].config_value = JSON.stringify(value);
  assert.equal((await nextWorker().provisionAccount(form, actor, customer)).code, 503);
  store.settings[0].config_value = original;
  id = 999;
  assert.equal((await nextWorker().provisionAccount(form, actor, customer)).code, 409);
  id = 661;
  assert.equal((await nextWorker().provisionAccount(form, actor, customer)).code, 409);
  assert.equal(attempts, 1);
  assert.equal(inserts.length, 1);
});

test("a handover cannot be replayed at or after 24 hours", async () => {
  failed = true;
  assert.equal((await nextWorker().provisionAccount(form, actor, customer)).code, 503);
  failed = false;
  time += 86400000;
  assert.equal((await nextWorker().provisionAccount(form, actor, customer)).code, 409);
  assert.equal(attempts, 1);
});

test("the remote address must still resolve to the reserved id immediately before activation", async () => {
  failed = true;
  assert.equal((await nextWorker().provisionAccount(form, actor, customer)).code, 503);
  failed = false;
  const find = laravel.client.postForm;
  let views = 0;
  find.mock.mockImplementation(async path => {
    assert.equal(path, "/api/reactexistmail");
    views++;
    return { ok: true, httpStatus: 200, body: {
      status: "1", flag: "exist", data: { userid: views === 1 ? id : 999, email: form.email, lastname: form.lastname, mobile: form.mobile },
    } };
  });
  assert.equal((await nextWorker().provisionAccount(form, actor, customer)).code, 503);
  assert.equal(local, false);
});

test("an outage recording the receipt blocks registration before any remote mutation", async () => {
  store.configuration = async sql => {
    if (sql.startsWith("SELECT")) return [[]];
    throw new Error("Database unavailable");
  };
  assert.equal((await nextWorker().provisionAccount(form, actor, customer)).code, 503);
  assert.equal(attempts, 0);
  assert.equal(local, false);
});

test("a committed profile stays successful if cleanup and activity logging fail", async () => {
  const config = store.configuration;
  store.configuration = async (sql, opts) => {
    if (local && sql.startsWith("INSERT")) throw new Error("Storage unavailable");
    return config(sql, opts);
  };
  log.writeActivity.mock.mockImplementation(async () => { throw new Error("Activity unavailable"); });
  assert.equal((await nextWorker().provisionAccount(form, actor, customer)).code, 201);
  assert.equal(local, true);
  assert.equal(attempts, 1);
});

test("admin activation requires the identity store to confirm the same verified id after the update", async () => {
  const service = nextWorker();
  const original = await request(service);
  verification = { id: 661, emailverification: "0" };
  assert.equal((await service.provisionAccount(original, actor, admin)).code, 503);
  assert.equal(local, false);
  assert.equal(attempts, 1);
  verification = { id: 995, emailverification: "1" };
  const next = await request(nextWorker());
  assert.equal((await nextWorker().provisionAccount(next, actor, admin)).code, 503);
  assert.equal(local, false);
  verification = { id: "661", emailverification: "1" };
  const correct = await request(nextWorker());
  assert.equal((await nextWorker().provisionAccount(correct, actor, admin)).code, 201);
  assert.equal(attempts, 1);
  assert.equal(local, true);
});

test("a nominal registration with the wrong remote surname must not commit", async () => {
  const call = laravel.client.postForm;
  call.mock.mockImplementation(async (path, fields) => {
    if (path === "/api/register") {
      id = fields.userid;
      return { ok: true, httpStatus: 200, body: { status: "success", data: { email: form.email } } };
    }
    if (path === "/api/reactexistmail") return { ok: true, httpStatus: 200, body: id ?
      { status: "1", flag: "exist", data: { email: form.email, userid: id, mobile: form.mobile, lastname: "Different" } } :
      { status: "0", flag: "not", message: "Email not found" } };
    throw new Error("Unexpected identity call");
  });
  assert.equal((await nextWorker().provisionAccount(form, actor, customer)).code, 503);
  assert.equal(local, false);
});

test("delivery after an unsuccessful durable reservation cannot produce an accepted code", async () => {
  models.OtpSession.create.mock.mockImplementation(async () => { throw new Error("Failed to record reservation"); });
  assert.equal((await nextWorker().requestVerification(form.email, actor, "admin")).code, 503);
  assert.equal(issued, 0);
  assert.equal(attempts, 0);
});

test("a durable receipt with a lost acknowledgement does not trigger a remote mutation until a safe retry", async () => {
  const sql = store.configuration;
  store.configuration = async (statement, options) => {
    const result = await sql(statement, options);
    if (statement.startsWith("INSERT")) throw new Error("Acknowledgement lost");
    return result;
  };
  assert.equal((await nextWorker().provisionAccount(form, actor, customer)).code, 503);
  assert.equal(attempts, 0);
  store.configuration = sql;
  assert.equal((await nextWorker().provisionAccount(form, actor, customer)).code, 201);
  assert.equal(inserts[1].id, 661);
  assert.equal(attempts, 1);
});
