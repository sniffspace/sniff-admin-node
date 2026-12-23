// Spaces part 2 QC: switching on/off, delete, reviews (hide/show) and history -
// every route's validation and wording, who may do what, the field-by-field
// history, the stored-text cleaner and the S3 folder rule. The helpers are
// stubbed on their module seams, so no request here reaches a database, Laravel
// or S3; the writes themselves (locks, counts, rating recalc, live date, logs)
// are proven on a throwaway database copy (CHANGE log).
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");

const app = require("../src/bootstrap/app");
const laravel = require("../src/services/laravel.service");
const authHelper = require("../src/modules/auth/auth.helper");
const manage = require("../src/modules/spaces/spaces.manage");
const reviews = require("../src/modules/spaces/spaces.reviews");
const history = require("../src/modules/spaces/spaces.history");
const s3 = require("../src/services/s3.service");
const { toDisplayText } = require("../src/helpers/storedText.helper");
const fakeDb = require("./_fake-db");
const { unlock: unlockIdentityAccess, access: identityAccessStore } = require("./_identity-access");

const ROLES = [
  { id: 1, name: "Administrator", access_level: "all", access_type: "all" },
  { id: 7, name: "Viewer", access_level: "admin", access_type: "selected" },
  { id: 8, name: "Editor", access_level: "admin", access_type: "selected" },
];
const ACTIONS = [
  { id: 300, module_key: "mod_adminspace", action: "space_list" },
  { id: 301, module_key: "mod_adminspace", action: "space_edit" },
  { id: 302, module_key: "mod_adminspace", action: "space_delete" },
];
const person = (id, roll_id) => ({ id, firstname: `F${id}`, lastname: "L***", email: "x", roll_id, active: "1", is_deleted: "0", is_2fa_enable: "0", emailverification: "1" });

let db;
let calls;
const saved = {};
const STUBBED = [
  [manage, ["setActive", "deleteSpace", "deletionPreview"]],
  [reviews, ["list", "setVisible", "editReview", "deleteReview"]],
  [history, ["list"]],
];
const okAnswer = (data = {}) => ({ status: "1", code: 200, type: "ok", message: "Done.", data });

beforeEach(() => {
  authHelper.resetLockouts();
  /* The fake database numbers sessions from 1 in every test, so a window left open by an earlier test would belong
     to this test's session of the same number. */
  identityAccessStore._reset();
  calls = [];
  for (const [mod, names] of STUBBED)
    for (const name of names) {
      saved[`${name}@${STUBBED.indexOf(STUBBED.find(([m]) => m === mod))}`] = mod[name];
      mod[name] = async (...args) => {
        calls.push({ name, args });
        return okAnswer({ stubbed: name });
      };
    }
  saved.check = laravel.checkEmailPassword;
  db = fakeDb.install({
    Roll: ROLES,
    ModuleAction: ACTIONS,
    RollAction: [
      { roll_id: 7, action_id: 300 },
      { roll_id: 8, action_id: 300 },
      { roll_id: 8, action_id: 301 },
    ],
    User: [person(1, 1), person(3, 7), person(4, 8)],
  });
  laravel.checkEmailPassword = async (email, password) => {
    const id = Number(/^u(\d+)@t\.example$/.exec(email)?.[1]);
    return id && password === "pw" ? { result: "valid", user: { id, email, lastname: "R" } } : { result: "invalid" };
  };
});
afterEach(() => {
  db.restore();
  for (const [mod, names] of STUBBED) for (const name of names) mod[name] = saved[`${name}@${STUBBED.indexOf(STUBBED.find(([m]) => m === mod))}`];
  laravel.checkEmailPassword = saved.check;
});

/* CHANGE-2820 - the host's real name needs the access code; `as()` has entered it. */
const as = async (id, { withAccessCode = true } = {}) => {
  const token = (await request(app).post("/api/auth/sign-in").send({ email: `u${id}@t.example`, password: "pw" })).body.data.token;
  if (withAccessCode) unlockIdentityAccess(token);
  const auth = (r) => r.set("Authorization", `Bearer ${token}`);
  return {
    get: (url) => auth(request(app).get(url)),
    post: (url, body) => auth(request(app).post(url)).send(body),
    patch: (url, body) => auth(request(app).patch(url)).send(body),
    put: (url, body) => auth(request(app).put(url)).send(body),
  };
};

test("who may do what: viewing is spaces.view, switching spaces.edit, deleting spaces.delete, changing a review reviews.edit", async () => {
  const viewer = await as(3);
  const editor = await as(4);
  const owner = await as(1);
  assert.equal((await viewer.get("/api/spaces/565/reviews")).status, 200);
  assert.equal((await viewer.get("/api/spaces/565/history")).status, 200);
  for (const [method, url, body] of [
    ["patch", "/api/spaces/565/status", { active: false }],
    ["patch", "/api/spaces/565/reviews/9", { visible: false }],
    ["get", "/api/spaces/565/deletion"],
    ["post", "/api/spaces/565/delete", { confirm: "10565" }],
  ]) {
    const res = await viewer[method](url, body);
    assert.equal(res.status, 403, `${method} ${url} must be refused for a viewer`);
    assert.equal(res.body.success, "0");
  }
  assert.equal((await editor.patch("/api/spaces/565/status", { active: false })).status, 200);
  assert.equal((await editor.patch("/api/spaces/565/reviews/9", { visible: false })).status, 403, "a space editor is not a review editor");
  assert.equal((await owner.patch("/api/spaces/565/reviews/9", { visible: false })).status, 200);
  assert.equal((await editor.post("/api/spaces/565/delete", { confirm: "10565" })).status, 403, "editing does not include deleting");
  assert.equal((await owner.post("/api/spaces/565/delete", { confirm: "10565" })).status, 200);
  const del = calls.find((c) => c.name === "deleteSpace");
  assert.deepEqual(del.args.slice(0, 2), [565, "10565"]);
  assert.equal(del.args[2].id, 1, "the actor is the signed-in admin, never a body field");
  const unauth = await request(app).patch("/api/spaces/565/status").send({ active: true });
  assert.equal(unauth.status, 401);
});

test("switch on/off: only a real true/false is accepted", async () => {
  const admin = await as(1);
  for (const [body, message] of [
    [{}, "Switched on is missing."],
    [{ active: "yes" }, "Switched on must be true or false."],
    [{ active: 1 }, "Switched on must be true or false."],
    [{ active: "true" }, "Switched on must be true or false."],
    [{ active: true, isdraft: 0 }, 'The isdraft field is not accepted here.'],
  ]) {
    const res = await admin.patch("/api/spaces/565/status", body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.body.message, message);
  }
  for (const id of ["0", "-1", "abc", "2147483648", "1.5"]) {
    const res = await admin.patch(`/api/spaces/${id}/status`, { active: true });
    assert.equal(res.status, 400, id);
    assert.equal(res.body.message, "That space id is not valid.");
  }
  assert.equal(calls.length, 0, "nothing reached the helper");
  const res = await admin.patch("/api/spaces/565/status", { active: false });
  assert.equal(res.status, 200);
  assert.deepEqual(calls[0].args.slice(0, 2), [565, false]);
});

test("delete: the typed word is required and passed through untouched (the helper checks it is DELETE)", async () => {
  const admin = await as(1);
  for (const [body, message] of [
    [{}, "Type DELETE to confirm."],
    [{ confirm: "" }, "Type DELETE to confirm."],
    [{ confirm: "1".repeat(21) }, "Type DELETE to confirm."],
  ]) {
    const res = await admin.post("/api/spaces/565/delete", body);
    assert.equal(res.status, 400);
    assert.equal(res.body.message, message);
  }
  assert.equal((await admin.post("/api/spaces/565/delete", { confirm: "1".repeat(20) })).status, 200, "20 characters is the boundary");
  assert.equal((await admin.get("/api/spaces/565/deletion")).status, 200);
});

test("reviews: list filters and paging, hide/show with an optional reason (free-text rule, 500 characters)", async () => {
  const admin = await as(1);
  const list = await admin.get("/api/spaces/565/reviews?visibility=hidden&page=2&per_page=50");
  assert.equal(list.status, 200);
  assert.deepEqual(calls[0].args, [565, { visibility: "hidden", page: 2, per_page: 50, about: "space" }]);
  await admin.get("/api/spaces/565/reviews?about=guests");
  assert.equal(calls.at(-1).args[1].about, "guests", "the host's reviews of guests and dogs");
  assert.equal((await admin.get("/api/spaces/565/reviews?about=dogs")).body.message, "Reviews must be about the space or by its host about guests.");
  await admin.get("/api/spaces/565/reviews");
  assert.deepEqual(calls.at(-1).args[1], { visibility: "all", page: 1, per_page: 25, about: "space" }, "defaults");
  for (const [qs, message] of [
    ["visibility=deleted", "Show must be all, shown or hidden."],
    ["per_page=20", "Rows per page must be 10, 25, 50 or 100."],
    ["page=0", "Page must be 1 or more."],
  ]) {
    const res = await admin.get(`/api/spaces/565/reviews?${qs}`);
    assert.equal(res.status, 400, qs);
    assert.equal(res.body.message, message);
  }
  for (const [body, message] of [
    [{}, "Shown is missing."],
    [{ visible: "0" }, "Shown must be true or false."],
    [{ visible: false, reason: "<script>" }, "The reason can't contain < or >."],
    [{ visible: false, reason: "a".repeat(501) }, "The reason can be up to 500 characters."],
    [{ visible: false, status: "0" }, 'The status field is not accepted here.'],
  ]) {
    const res = await admin.patch("/api/spaces/565/reviews/9", body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.body.message, message);
  }
  const res = await admin.patch("/api/spaces/565/reviews/9", { visible: false, reason: `  ${"a".repeat(500)}  ` });
  assert.equal(res.status, 200, "500 characters after trimming is accepted");
  const hide = calls.find((c) => c.name === "setVisible");
  assert.deepEqual(hide.args.slice(0, 3), [565, 9, { visible: false, reason: "a".repeat(500) }]);
  assert.equal((await admin.patch("/api/spaces/565/reviews/0", { visible: true })).body.message, "That review id is not valid.");
});

test("history: the two logs, kinds of change and paging", async () => {
  const admin = await as(1);
  await admin.get("/api/spaces/565/history?source=old_site&page=3");
  /* The third argument is whether real details may be shown. `as()` has entered the access code, so the history -
     a list - shows real details too (owner, 4 Dec 2026, replacing the 26 Nov rule that kept lists masked). */
  assert.deepEqual(calls[0].args, [565, { source: "old_site", page: 3, per_page: 25 }, true]);
  await admin.get("/api/spaces/565/history?action=deactivate");
  assert.equal(calls[1].args[1].action, "DEACTIVATE", "the kind is matched whatever its case");
  for (const [qs, message] of [
    ["source=laravel", "The log must be app or old_site."],
    ["action=DROP", "That kind of change is not one the log knows."],
  ]) {
    const res = await admin.get(`/api/spaces/565/history?${qs}`);
    assert.equal(res.status, 400);
    assert.equal(res.body.message, message);
  }
  const masked = await as(1, { withAccessCode: false });
  await masked.get("/api/spaces/565/history");
  assert.equal(calls.at(-1).args[2], false, "without the code the history stays masked");
});

test("history shows what changed field by field, in plain words, without noise columns", () => {
  const edit = history.changesOf(
    JSON.stringify([
      {
        old: { id: 5, name: "Big Yard", hourrate: "15.00", updated_date: "x", isactive: 1, working_hours: { a: 1 }, longdesc: "same" },
        new: { id: 5, name: "Big Yard Bondi", hourrate: 15, updated_date: "y", isactive: 0, working_hours: { a: 2 }, longdesc: "same" },
      },
    ]),
  );
  assert.deepEqual(
    edit.map((c) => [c.label, c.from, c.to]),
    [
      ["Name", "Big Yard", "Big Yard Bondi"],
      ["Switched on", "Yes", "No"],
      ["Opening hours", '{"a":1}', '{"a":2}'],
    ],
    "15.00 and 15 are the same price; ids and timestamps are noise",
  );
  const created = history.changesOf({ new: { name: "New", hourrate: 10, location_lat: 1, some_internal_flag: "1" } });
  assert.deepEqual(
    created.map((c) => [c.label, c.from, c.to]),
    [
      ["Name", null, "New"],
      ["Price per hour", null, "$10.00"],
    ],
  );
  const review = history.changesOf([{ old: { status: "1", avg_rating: 4.2 }, new: { status: "0", avg_rating: 4.5 } }]);
  assert.deepEqual(review.map((c) => [c.label, c.from, c.to]), [["Status", "Shown", "Hidden"], ["Rating", "4.2", "4.5"]]);
  const long = history.changesOf([{ old: { longdesc: "a".repeat(6000) }, new: { longdesc: "b".repeat(6000) } }]);
  assert.equal(long[0].to.length, 5001, "an edit keeps 5,000 characters, then an ellipsis");
  assert.equal(history.changesOf({ new: { longdesc: "b".repeat(400) } })[0].to.length, 301, "a new row is summed up: 300 characters and an ellipsis");
  assert.deepEqual(history.changesOf("not json"), []);
  assert.deepEqual(history.changesOf(null), []);
  assert.equal(history.changesOf([{ old: { longdesc: "a<br>b" }, new: { longdesc: "c" } }])[0].from, "a b", "stored markup is shown as text");
});

test("stored text: <br> becomes a line break, other markup and entities never reach a screen", () => {
  assert.equal(toDisplayText("Great space<br>Loved it<br/>"), "Great space\nLoved it");
  assert.equal(toDisplayText("<b>Bold</b> &amp; <i>more</i>"), "Bold & more");
  assert.equal(toDisplayText("a<script>x</script>b"), "a x b");
  assert.equal(toDisplayText("&amp;lt;tag&amp;gt;"), "&lt;tag&gt;", "decoded once, never twice");
  assert.equal(toDisplayText("one<br>two", { singleLine: true }), "one two");
  assert.equal(toDisplayText(null), "");
});

test("S3: only the host's own space folder is ever touched; no bucket = nothing attempted", async () => {
  const env = { bucket: process.env.AWS_S3_BUCKET, region: process.env.AWS_REGION, base: process.env.AWS_S3_PUBLIC_BASE_URL };
  try {
    delete process.env.AWS_S3_BUCKET;
    assert.deepEqual(await s3.deletePhotos(["https://cdn.example/501/space/a.jpg"], "501/space"), { removed: [], skipped: "not_configured" });

    process.env.AWS_S3_BUCKET = "sniff-bucket";
    process.env.AWS_REGION = "ap-southeast-2";
    process.env.AWS_S3_PUBLIC_BASE_URL = "https://cdn.example/media";
    const sent = [];
    s3.setClientForTests({ send: async (cmd) => sent.push(cmd.input.Key) });
    const photos = JSON.stringify([
      "https://cdn.example/media/501/space/1_main_a.jpg",
      "https://sniff-bucket.s3.ap-southeast-2.amazonaws.com/501/space/1_thumb_a.jpg",
      "https://cdn.example/media/777/space/someone-else.jpg",
      "https://old-site.example/uploads/space/legacy.jpg",
      "https://cdn.example/media/501/spaceX/near-miss.jpg",
    ]);
    const result = await s3.deletePhotos([photos, null, ""], "501/space");
    assert.deepEqual(result.removed.sort(), ["501/space/1_main_a.jpg", "501/space/1_thumb_a.jpg"]);
    assert.deepEqual(sent.sort(), ["501/space/1_main_a.jpg", "501/space/1_thumb_a.jpg"]);
    assert.deepEqual(await s3.deletePhotos([photos], ""), { removed: [], skipped: "no_prefix" });
    assert.deepEqual(await s3.deletePhotos(["https://old-site.example/x.jpg"], "501/space"), { removed: [], skipped: "none_of_ours" });
    s3.setClientForTests({ send: async () => Promise.reject(Object.assign(new Error("denied"), { name: "AccessDenied" })) });
    assert.deepEqual(await s3.deletePhotos([photos], "501/space"), { removed: [], error: "AccessDenied" }, "a failure is reported, never thrown");
  } finally {
    s3.setClientForTests(null);
    for (const [k, v] of [["AWS_S3_BUCKET", env.bucket], ["AWS_REGION", env.region], ["AWS_S3_PUBLIC_BASE_URL", env.base]]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("editing a review: the app's rules (1-5 in half stars, 2000 characters, no < >, restricted words), and who may", async () => {
  const admin = await as(1);
  const good = { rating: 4.5, text: "Lovely yard", anonymous: false };
  for (const [body, message] of [
    [{ ...good, rating: undefined }, "Please select a star rating."],
    [{ ...good, rating: 0.5 }, "The rating must be from 1 to 5 stars."],
    [{ ...good, rating: 5.5 }, "The rating must be from 1 to 5 stars."],
    [{ ...good, rating: 4.3 }, "The rating goes in whole or half stars."],
    [{ ...good, rating: "four" }, "The rating must be a number from 1 to 5."],
    [{ ...good, text: undefined }, "The review text is missing (send an empty text for none)."],
    [{ ...good, text: "a".repeat(2001) }, "The review can be up to 2000 characters."],
    [{ ...good, text: "<b>hi</b>" }, "The review can't contain < or >."],
    [{ ...good, text: "Message the SniffSpace admin" }, "“SniffSpace, admin” is not allowed here. Please use different wording."],
    [{ ...good, anonymous: "1" }, "Anonymous must be true or false."],
    [{ ...good, user_id: 5 }, 'The user_id field is not accepted here.'],
  ]) {
    const res = await admin.put("/api/spaces/565/reviews/9", body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.body.message, message);
  }
  for (const [rating, text] of [[1, ""], [5, "a".repeat(2000)], [3.5, "  Good dog park, says the host  "]]) {
    const res = await admin.put("/api/spaces/565/reviews/9", { ...good, rating, text });
    assert.equal(res.status, 200, `${rating} / ${text.length}`);
  }
  const last = calls.filter((c) => c.name === "editReview").at(-1);
  assert.deepEqual(last.args.slice(0, 3), [565, 9, { rating: 3.5, text: "Good dog park, says the host", anonymous: false }], "trimmed, nothing added");
  const viewer = await as(3);
  assert.equal((await viewer.put("/api/spaces/565/reviews/9", good)).status, 403);
});

test("deleting a review: the typed word and an optional reason; a viewer cannot", async () => {
  const admin = await as(1);
  for (const [body, message] of [
    [{}, "Type DELETE to confirm."],
    [{ confirm: "" }, "Type DELETE to confirm."],
    [{ confirm: "DELETE", reason: "<x>" }, "The reason can't contain < or >."],
  ]) {
    const res = await admin.post("/api/spaces/565/reviews/9/delete", body);
    assert.equal(res.status, 400);
    assert.equal(res.body.message, message);
  }
  assert.equal((await admin.post("/api/spaces/565/reviews/9/delete", { confirm: "DELETE", reason: "Abusive" })).status, 200);
  assert.deepEqual(calls.find((c) => c.name === "deleteReview").args.slice(0, 3), [565, 9, { confirm: "DELETE", reason: "Abusive" }]);
  const viewer = await as(3);
  assert.equal((await viewer.post("/api/spaces/565/reviews/9/delete", { confirm: "DELETE" })).status, 403);
});
