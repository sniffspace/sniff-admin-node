const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const app = require("../src/bootstrap/app");
const auth = require("../src/modules/auth/auth.session");
const access = require("../src/services/identity-access.service");
const scan = require("../src/modules/logs/logs.scan");
const { layOut } = require("../src/modules/logs/logs.entry");

const reason = "Choose another date for this booking.";

/**
 * Builds a synthetic API record with deliberately contradictory HTTP and application results.
 * @param {unknown} message - Recorded response message.
 * @returns {string} A stored activity-log copy.
 */
function stored(message) {
  return JSON.stringify({
    request: { method: "POST", path: "/api/bookings?token=private-query", payload: { token: "private-input" } },
    response: { status_code: 200, success: "0", message, type: "validation_error", access_token: "private-output" },
  });
}

test("the recorded response reason is exposed only during this session's access window", async t => {
  let open = false;
  t.mock.method(auth, "resolveSession", async () => ({ ok: true, authId: 51, admin: { id: 7, permissions: ["logs.view"] } }));
  t.mock.method(access, "isRevealed", id => open && id === 51);
  t.mock.method(scan, "read", async sql => {
    if (!sql.includes("part_description")) return [];
    return [{
      id: 17, log_type: "api:booking", part_log_type: "api:booking", json_format: "1",
      created_date: "2026-12-16 10:22:33", summary_preview: "Booking request", part_description: "Booking request",
      ...(sql.includes("part_save_new_data") ? { part_save_new_data: stored(reason) } : {}),
    }];
  });
  for (const revealed of [false, true, false]) {
    open = revealed;
    const { body } = await request(app).get("/api/logs/17").set("Authorization", "Bearer test-session").expect(200);
    assert.equal(body.success, "1");
    assert.equal(body.data.identity_revealed, revealed);
    assert.doesNotMatch(JSON.stringify(body), /private-(query|input|output)/);
    assert.equal(body.data.diagnosis.report.includes(reason), false);
    if (revealed) {
      assert.equal(body.data.call.message, reason);
      assert.equal(body.data.call.outcome, "Failed");
      assert.equal(body.data.call.status, "200 OK");
      const response = body.data.sections.find(section => section.key === "response");
      assert.equal(response.facts.filter(fact => fact.value === reason).length, 1);
    } else {
      assert.equal(body.data.call, null);
      assert.equal(JSON.stringify(body).includes(reason), false);
    }
  }
});

test("missing, redacted and non-text messages never generate a guessed reason", () => {
  for (const value of [null, undefined, 0, false, "", "  ", [], { detail: "nested" }, "[REDACTED]"]) {
    const { call } = layOut({ after: stored(value) });
    assert.equal(call.message, undefined);
  }
  const { call } = layOut({ after: JSON.stringify({ response: { status_code: 422, errors: { field: reason } } }) });
  assert.equal(call.message, undefined);
  assert.equal(layOut({ after: stored("  " + reason + "  ") }).call.message, reason);
});

test("credential and contact screening happens before any response text reaches the summary", () => {
  for (const text of [
    "Bearer test-secret", "access_token=test-secret", "verification code is 349211",
    "person@example.test", "0412 345 678", "https://example.test/?token=test-secret",
  ]) {
    const result = layOut({ after: stored(text) });
    assert.equal(result.call.message, undefined);
    assert.doesNotMatch(JSON.stringify(result), /test-secret|349211|person@example|0412 345 678/);
  }
});
