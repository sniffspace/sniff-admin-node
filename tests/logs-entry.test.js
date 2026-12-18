// The entry page: what was sent, what came back, where it came from and what changed, laid out
// by Node so the screen only renders it - and never laid out from half a stored text.
const test = require("node:test");
const assert = require("node:assert/strict");
const logs = require("../src/modules/logs/logs.helper");
const q = require("../src/modules/logs/logs.queries");
const { layOut, flatten, compare, MAX_ROWS } = require("../src/modules/logs/logs.entry");
const { database } = require("./logs-scale.fixture.cjs");

const TRAIL = {
  request: { method: "post", path: "/api/payment/stripepayment", params: {}, query: { ref: "app" },
    payload: { laravel_token: "[REDACTED]", space_id: "1099", dogs: [{ id: 5, name: "Bruno" }, { id: 6, name: null }], tags: ["a", "b"], comment: "", save_card: true }, has_files: false },
  response: { status_code: 422, success: "0", type: "validation_error", message: "Choose a time that is still free." },
  client: { ip: "203.0.113.9", location: { city: "Sydney", state: "NSW", loc: null, note: "" }, user_agent: "SniffSpace/3.1 (iPhone)", origin: "https://app.example", referer: "https://app.example/pay",
    accept_language: "en-AU", device: { device_uid: "abc-123", platform: "ios" }, auth_type: "login_token" },
  meta: { duration_ms: 1234, logged_at: "2026-12-01T01:02:03.000Z" },
};
const row = (fields) => ({ id: 9, user_id: 7, user_name: "Test fixture", user_type: "Guest", user: "t@example.test", job_id: 1099, log_type: "api:stripepayment",
  description: "Choose a time that is still free.", created_date: "2026-12-01 12:02:03", json_format: "1", ...fields });

test("an API call is laid out as what was sent, what came back and where it came from", () => {
  const { call, sections, raw } = layOut({ after: JSON.stringify(TRAIL), before: "", request: JSON.stringify({ method: "POST", ip: "203.0.113.9" }) });
  assert.deepEqual(call, { method: "POST", path: "/api/payment/stripepayment", status: "422 Not valid", outcome: "Failed", tone: "danger", took: "1,234 ms", message: "Choose a time that is still free." });
  assert.deepEqual(sections.map((s) => s.key), ["request", "response", "client"], "the device request is not repeated: the trail already holds it");
  const [sent, back, from] = sections;
  assert.deepEqual(sent.facts.map((f) => [f.label, f.value]), [["Method", "POST"], ["Address", "/api/payment/stripepayment"], ["Files attached", "No"]]);
  assert.deepEqual(sent.groups.map((g) => g.title), ["Fields sent", "After the question mark"]);
  assert.deepEqual(sent.groups[0].rows, [
    { name: "laravel_token", value: "Hidden when it was recorded", state: "hidden" },
    { name: "space_id", value: "1099", state: "" },
    { name: "dogs[0].id", value: "5", state: "" },
    { name: "dogs[0].name", value: "Bruno", state: "" },
    { name: "dogs[1].id", value: "6", state: "" },
    { name: "dogs[1].name", value: "", state: "empty" },
    { name: "tags", value: "a, b", state: "" },
    { name: "comment", value: "", state: "empty" },
    { name: "save_card", value: "true", state: "" },
  ]);
  assert.deepEqual(back.facts.map((f) => [f.label, f.value]), [["Result", "Failed"], ["HTTP status", "422 Not valid"], ["Message", "Choose a time that is still free."],
    ["Answer type", "validation_error"], ["Time taken", "1,234 ms"], ["Recorded at", "2026-12-01T01:02:03.000Z"]]);
  assert.equal(back.facts[0].tone, "danger");
  assert.deepEqual(from.facts.map((f) => f.label), ["IP address", "Location", "Signed in with", "Site it came from", "Page it came from", "Language", "Browser or app"]);
  assert.equal(from.facts[1].value, "Sydney, NSW");
  assert.deepEqual(from.groups[0].rows.map((r) => r.name), ["device_uid", "platform"]);
  assert.equal(raw[0].title, "The whole record");
  assert.equal(raw[0].text, JSON.stringify(TRAIL, null, 2));
});

test("a successful call says so, and facts that were not recorded are left out rather than shown empty", () => {
  const { call, sections } = layOut({ after: JSON.stringify({ request: { method: "GET", path: "/api/x", payload: {} }, response: { status_code: 200, success: "1" } }) });
  assert.deepEqual([call.outcome, call.tone, call.status, call.took], ["Succeeded", "success", "200 OK", ""]);
  assert.deepEqual(sections[0].groups[0], { title: "Fields sent", rows: [], cut: false, empty: "No fields were sent." });
  assert.deepEqual(sections[1].facts.map((f) => f.label), ["Result", "HTTP status"]);
  assert.deepEqual(sections[2].facts, []);
});

test("a before and an after copy become one comparison, changed values first", () => {
  const before = { name: "Old", price: 10, open: true, notes: null, gone: "x" };
  const after = { name: "New", price: 10, open: true, notes: "", added: 1 };
  const { sections, call } = layOut({ before: JSON.stringify(before), after: JSON.stringify(after) }, ["price"]);
  assert.equal(call, null);
  assert.equal(sections[0].key, "changes");
  assert.deepEqual(sections[0].compare.map((r) => [r.name, r.before, r.after, r.changed]), [
    ["name", "Old", "New", true],
    /* the writer itself said it changed this column, even though both copies read the same */
    ["price", "10", "10", true],
    ["gone", "x", "", true],
    ["added", "", "1", true],
    ["open", "true", "true", false],
    ["notes", "", "", false],
  ]);
  assert.equal(sections[0].changed_count, 4);
  assert.deepEqual(compare({ a: 1 }, { a: 1 }, []).map((r) => [r.before_state, r.after_state]), [["", ""]]);
  const lost = sections[0].compare.find((r) => r.name === "gone");
  assert.deepEqual([lost.before_state, lost.after_state], ["", "absent"]);
});

test("stored text that is not JSON is shown as stored, and one copy alone is listed as its values", () => {
  const text = layOut({ after: "name=Old, price=10", before: "a:1:{s:4:\"name\";}" });
  assert.deepEqual(text.sections, []);
  assert.deepEqual(text.raw.map((r) => [r.title, r.text, r.json]), [["After", "name=Old, price=10", false], ["Before", "a:1:{s:4:\"name\";}", false]]);
  const alone = layOut({ after: JSON.stringify({ url: "/x", stack: "Error: boom\n  at a" }), request: JSON.stringify({ ip: "203.0.113.9" }) });
  assert.deepEqual(alone.sections.map((s) => [s.key, s.title]), [["after", "What was recorded"], ["device", "Where it came from"]]);
  assert.equal(alone.sections[0].groups[0].rows[1].value, "Error: boom\n  at a");
  assert.deepEqual(layOut({}).sections, []);
  assert.deepEqual(layOut({}).raw, []);
});

test("a very wide or very deep copy is cut to a fixed number of rows and says so", () => {
  const wide = Object.fromEntries(Array.from({ length: MAX_ROWS + 40 }, (_, i) => ["k" + i, i]));
  const { sections } = layOut({ after: JSON.stringify(wide) });
  assert.equal(sections[0].groups[0].rows.length, MAX_ROWS);
  assert.equal(sections[0].groups[0].cut, true);
  let deep = "end";
  for (let i = 0; i < 12; i++) deep = { n: deep };
  const rows = flatten(deep);
  assert.equal(rows.length, 1);
  assert.match(rows[0].name, /^n(\.n){5}$/);
  assert.match(rows[0].value, /^\{"n":/);
});

test("the entry page carries the layout only for a session that has entered its code", async (t) => {
  database(t, [row({ save_new_data: JSON.stringify(TRAIL), device_request: JSON.stringify({ ip: "203.0.113.9" }) }),
    row({ id: 8, created_date: "2026-12-01 12:00:00" }), row({ id: 12, created_date: "2026-12-01 12:05:00" })]);
  const hidden = (await logs.one(9, false)).data;
  assert.deepEqual([hidden.call, hidden.sections, hidden.raw, hidden.before, hidden.after, hidden.request], [null, [], [], "", "", ""]);
  assert.match(hidden.stored_notice, /Enter your access code/);
  assert.equal(JSON.stringify(hidden).includes("203.0.113.9"), false, "nothing of the stored request leaves Node");
  assert.equal(hidden.title, "Choose a time that is still free.");
  assert.deepEqual(hidden.neighbours, { newer: { id: 12, href: "/system/logs/12" }, older: { id: 8, href: "/system/logs/8" } });
  assert.deepEqual(hidden.related.map((r) => r.href), ["/system/logs?user_id=7", "/system/logs?day_from=2026-12-01&day_to=2026-12-01",
    "/system/logs?log_type=api%3Astripepayment&day_from=2026-12-01&day_to=2026-12-01", "/system/logs?job_id=1099"]);
  assert.equal(hidden.related[1].label, "Everything on 1 Dec 2026");
  assert.equal(hidden.who.sign_in, "");
});

test("the first and the last entry of the log have no neighbour on that side", async (t) => {
  database(t, [row({ id: 8 }), row({ id: 9 })]);
  assert.deepEqual((await logs.one(8, false)).data.neighbours, { newer: { id: 9, href: "/system/logs/9" }, older: null });
  assert.deepEqual((await logs.one(9, false)).data.neighbours, { newer: null, older: { id: 8, href: "/system/logs/8" } });
  assert.equal((await logs.one(77, false)).code, 404);
});

test("an entry too long to read whole is never laid out from half its text", async (t) => {
  const long = JSON.stringify({ ...TRAIL, padding: "x".repeat(q.DETAIL_CHARS + 50) });
  database(t, [row({ save_new_data: long })]);
  /* identity lookups are not part of this test: the stored copies are read as an unlocked session reads them */
  const { identity } = require("../src/services/identity.service");
  t.mock.method(identity, "forList", async () => ({ ok: false, byId: new Map() }));
  const first = (await logs.one(9, true)).data;
  assert.deepEqual([first.call, first.sections, first.raw], [null, [], []]);
  assert.match(first.stored_notice, /too long to lay out/);
  assert.equal(first.text_page.next, 2);
  assert.equal(first.after.length, q.DETAIL_CHARS);
});

test("an unlocked session gets the layout", async (t) => {
  database(t, [row({ save_new_data: JSON.stringify(TRAIL) })]);
  const { identity } = require("../src/services/identity.service");
  t.mock.method(identity, "forList", async () => ({ ok: false, byId: new Map() }));
  const open = (await logs.one(9, true)).data;
  assert.equal(open.stored_notice, null);
  assert.equal(open.call.status, "422 Not valid");
  assert.deepEqual(open.sections.map((s) => s.key), ["request", "response", "client"]);
  assert.equal(open.who.sign_in, "t@example.test");
});
