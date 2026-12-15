const test = require("node:test");
const assert = require("node:assert/strict");
const { layOut, MAX_ROWS } = require("../src/modules/logs/logs.entry");
const { one, page } = require("../src/modules/logs/logs.helper");
const { database, LIST } = require("./logs-scale.fixture.cjs");

const event = {
  id: 11, user_id: null, log_type: "api:update", user_type: "Host", json_format: "1",
  description: "Request completed successfully.", created_date: "2026-12-14 09:11:48",
};
const api = {
  request: { method: "POST", path: "/api/change", body: { amount: 0, confirmed: false } },
  client: null, meta: null, response: { status_code: 422, type: "invalid", errors: { time: "Choose a time." } },
};

test("separates transport status from a missing or conflicting application result", () => {
  for (const [response, outcome] of [
    [{}, "Not recorded"], [{ status_code: 200 }, "Not recorded"], [null, "Not recorded"],
    [{ success: false }, "Failed"], [{ success: "0", status_code: 200 }, "Failed"],
    [{ success: true, status_code: 500 }, "Failed"], [{ status_code: 403 }, "Failed"],
    [{ status_code: -10, success: "maybe" }, "Not recorded"], [{ success: 1 }, "Succeeded"],
  ]) {
    const { call } = layOut({ after: JSON.stringify({ ...api, response }) });
    assert.equal(call.outcome, outcome);
    if (outcome === "Not recorded") assert.equal(call.tone, "neutral");
  }
});

test("shows response errors and nested data alongside a body with zero and false values", () => {
  const { sections } = layOut({ after: JSON.stringify({ ...api, response: { ...api.response, data: { value: 0 } } }) });
  const request = sections.find(s => s.key === "request");
  const response = sections.find(s => s.key === "response");
  assert.deepEqual(request.groups[0].rows.map(row => row.value), ["0", "false"]);
  assert.deepEqual(response.groups.flatMap(group => group.rows.map(row => row.value)), ["Choose a time.", "0"]);
});

test("changes appear before unchanged values even after the row limit, with no invented removals", () => {
  const before = Object.fromEntries(Array.from({ length: MAX_ROWS + 1 }, (_, i) => ["key" + i, i]));
  const after = { added: 1, ...before, ["key" + MAX_ROWS]: "different" };
  const { sections: [s] } = layOut({ before: JSON.stringify(before), after: JSON.stringify(after) });
  assert.equal(s.compare.length, MAX_ROWS);
  assert.equal(s.cut, true);
  assert.equal(s.changed_count, 2);
  assert.deepEqual(s.compare.filter(r => r.changed).map(r => r.name), ["key" + MAX_ROWS, "added"]);
});

test("malformed clients, deeply nested copies and awkward keys remain readable and bounded", () => {
  const text = '{"n":'.repeat(10000) + '0' + '}'.repeat(10000);
  const result = layOut({ after: text, request: "{broken" });
  assert.ok(JSON.stringify(result).length < 10000);
  const [section] = layOut({ before: '{"a.b":"before","a":{"b":"kept"}}', after: '{"a.b":"after","a":{"b":"kept"}}' }).sections;
  assert.equal(section.changed_count, 1);
  assert.equal(section.compare[0].before, "before");
});

test("the safe diagnostic report excludes stored descriptions, people, untrusted routes and payload values", async t => {
  const request = { ...api.request, path: "/api/change/private-route?token=secret-query",
    headers: { Authorization: "Bearer secret-auth", Cookie: "sid=secret-cookie" },
    payload: { password: "secret-pass", email: "private@example.test", accessCode: "secret-gate",
      card_number: "4111111111111111", token: "secret-token", notes: "private-note" } };
  const response = { ...api.response, message: "Invalid request for private@example.test", success: "0" };
  database(t, [{ ...event, save_new_data: JSON.stringify({ ...api, client: {}, meta: { duration_ms: 26 }, request, response }),
    description: "Sign-in failed for private@example.test token=secret-summary",
    device_request: "Authorization: Bearer secret-header", save_old_data: '{"password":"secret-incomplete"' }]);
  const detail = (await one(11, true)).data;
  assert.equal(detail.status.tone, "danger");
  assert.match(detail.diagnosis.explanation, /422/);
  assert.match(detail.diagnosis.report, /#11/);
  assert.match(detail.diagnosis.report, /422/);
  assert.doesNotMatch(detail.diagnosis.report, /private|secret-|invalid|example\.test/i);
  assert.doesNotMatch(JSON.stringify(detail), /secret-|4111111111111111|private@example\.test/);
  const hidden = (await one(11, false)).data;
  assert.equal(hidden.call, null);
  assert.doesNotMatch(JSON.stringify(hidden), /private|secret-|example\.test|422/);
  const list = (await page({ log_id: 11 }, LIST, false)).data;
  assert.doesNotMatch(JSON.stringify(list.rows), /private|secret-|example\.test/);
});

test("case-insensitive type, user type and literal text filters intersect on the same bounded selection", async t => {
  database(t, [event, { ...event, id: 12, user_type: "Guest" }]);
  const result = await page({ log_type: "API:UPDATE", user_type: "HOST", search: "ReQuEst" }, LIST, false);
  assert.deepEqual(result.data.rows.map(row => row.id), [11]);
  assert.equal(result.data.total, 1);
});

test("a newly populated object has no imaginary empty value among its changes", () => {
  const { sections: [section] } = layOut({ before: "{}", after: '{"booking_id":17}' });
  assert.deepEqual(section.compare.map(row => row.name), ["booking_id"]);
  assert.equal(section.changed_count, 1);
  assert.equal(layOut({ before: "{}", after: "{}" }).sections[0].compare.length, 0);
});

test("screens recovery codes, gateway keys, URL parameters and broken credentials without overprinting routes", () => {
  const request = { method: "GET", path: "/api/payment/callback?ticket=private-ticket&ref=private-ref",
    payload: { resetCode: "private-reset", stripeKey: "private-gateway", card: { number: "private-card" } } };
  const { call, raw } = layOut({ after: JSON.stringify({ request, response: {} }), request: "Private key: private-header" });
  assert.equal(call.path, "/api/payment/callback");
  assert.doesNotMatch(JSON.stringify(raw), /private-/);
});

test("a legacy response without a request uses only the supplied evidence", () => {
  const { call, sections } = layOut({ after: JSON.stringify({ response: { status_code: 429, type: "too_many_requests" } }) });
  assert.equal(call.status, "429 Too many requests");
  assert.equal(call.method, "");
  assert.equal(sections.some(section => section.key === "request"), false);
});
