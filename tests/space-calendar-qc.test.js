// Space calendar QC: the admin runs the APP'S calendar code, so the first test pins
// every copied file to sniff-node's, character for character. Then the routes
// (rights, the app's validation and wording) and the stand-ins (logs name the
// admin, never the host; no email). The writes are proven on a throwaway copy.
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const request = require("supertest");

const app = require("../src/bootstrap/app");
const laravel = require("../src/services/laravel.service");
const authHelper = require("../src/modules/auth/auth.helper");
const calendar = require("../src/modules/spaces/calendar/calendar.helper");
const appCalendar = require("../src/modules/spaces/calendar/app/helpers/calendar.helper");
const actor = require("../src/modules/spaces/calendar/calendar.actor");
const standIns = require("../src/modules/spaces/calendar/app/helpers/stand-ins");
const manage = require("../src/modules/spaces/spaces.manage");
const log = require("../src/helpers/log.helper");
const { sequelize } = require("../src/bootstrap/database");
const fakeDb = require("./_fake-db");

const { SNIFF_NODE_SRC: APP, NOT_FOUND } = require("../scripts/sibling-repos");
const OURS = path.join(__dirname, "../src/modules/spaces/calendar/app");
const read = (p) => fs.readFileSync(p, "utf8").replace(/\r\n/g, "\n");

test("the copied calendar code is the app's, character for character (re-copy, never edit)", (t) => {
  if (!fs.existsSync(APP)) return t.skip(NOT_FOUND);
  for (const f of ["helpers/calendar.helper.js", "helpers/bookingWindow.helper.js", "helpers/siteClock.helper.js", "helpers/spaceCalendarGate.helper.js", "helpers/calendarDate.helper.js", "services/spaceTimezone.service.js", "services/spaceUnavailable.service.js"]) {
    assert.equal(read(path.join(OURS, f)), read(path.join(APP, f)), `${f} differs from sniff-node - copy it again`);
  }
  /* The validator: the two copied sections must appear in the app's validator unchanged. */
  const ours = read(path.join(OURS, "middlewares/calendar.validator.js"));
  const theirs = read(path.join(APP, "middlewares/validator.js"));
  const iso = ours.slice(ours.indexOf("const isoDateField"), ours.indexOf("/* ---- copied: calendar block ---- */")).trimEnd();
  const block = ours.slice(ours.indexOf("const CALENDAR_TIME_PATTERN"), ours.indexOf("\nmodule.exports")).trimEnd();
  assert.ok(theirs.includes(iso), "isoDateField differs from the app's");
  assert.ok(theirs.includes(block), "the calendar validation block differs from the app's");
});

let db;
const saved = {};
const SPACE = { id: 511, space_id: 300511, userid: 990000804, name: "Free range", state: "WA", latitude: -32.24, longitude: 115.9, isdraft: 0, isactive: 1, is_deleted: null };
beforeEach(() => {
  authHelper.resetLockouts();
  Object.assign(saved, { query: sequelize.query, check: laravel.checkEmailPassword, create: appCalendar.createCalendarHelper, get: appCalendar.getCalendarHelper });
  sequelize.query = async (sql) => (/FROM dtm_spaces WHERE id = :id/.test(sql) ? [[{ ...SPACE }]] : [[]]);
  db = fakeDb.install({
    Roll: [
      { id: 1, name: "Administrator", access_level: "all", access_type: "all" },
      { id: 7, name: "Viewer", access_level: "admin", access_type: "selected" },
      { id: 8, name: "Calendar", access_level: "admin", access_type: "selected" },
    ],
    ModuleAction: [
      { id: 300, module_key: "mod_adminspace", action: "space_list" },
      { id: 301, module_key: "mod_adminspace", action: "update_calender" },
    ],
    RollAction: [{ roll_id: 7, action_id: 300 }, { roll_id: 8, action_id: 300 }, { roll_id: 8, action_id: 301 }],
    User: [1, 3, 4].map((id) => ({ id, firstname: `F${id}`, lastname: "L***", email: "x", roll_id: { 1: 1, 3: 7, 4: 8 }[id], active: "1", is_deleted: "0", is_2fa_enable: "0", emailverification: "1" })),
  });
  laravel.checkEmailPassword = async (email, password) => {
    const id = Number(/^u(\d+)@t\.example$/.exec(email)?.[1]);
    return id && password === "pw" ? { result: "valid", user: { id, email, lastname: "R" } } : { result: "invalid" };
  };
});
afterEach(() => {
  db.restore();
  sequelize.query = saved.query;
  laravel.checkEmailPassword = saved.check;
  appCalendar.createCalendarHelper = saved.create;
  appCalendar.getCalendarHelper = saved.get;
});
const as = async (id) => {
  const token = (await request(app).post("/api/auth/sign-in").send({ email: `u${id}@t.example`, password: "pw" })).body.data.token;
  return { put: (url, b) => request(app).put(url).set("Authorization", `Bearer ${token}`).send(b), get: (url) => request(app).get(url).set("Authorization", `Bearer ${token}`) };
};
const HOURS = { start_time: { Monday: ["7:00 AM"] }, end_time: { Monday: ["5:30 PM"] } };

test("rights: reading is spaces.view, saving is spaces.calendar (myAdmin's update_calender)", async () => {
  appCalendar.getCalendarHelper = async () => ({ status: "0", code: 404, message: "No calendar data found" });
  appCalendar.createCalendarHelper = async () => ({ status: "1", type: "update_calendar" });
  sequelize.transaction = sequelize.transaction; // the lock is stood in for below
  const lockHelper = require("../src/helpers/lock.helper");
  const realLock = lockHelper.withNamedLock;
  lockHelper.withNamedLock = async (_k, _b, work) => work();
  try {
    const viewer = await as(3);
    const got = await viewer.get("/api/spaces/511/calendar");
    assert.equal(got.status, 200);
    assert.equal(got.body.data.has_row, false);
    assert.equal((await viewer.put("/api/spaces/511/calendar", { working_hours: HOURS })).status, 403);
    const keeper = await as(4);
    assert.equal((await keeper.put("/api/spaces/511/calendar", { working_hours: HOURS })).status, 200);
  } finally {
    lockHelper.withNamedLock = realLock;
  }
});

test("the app's validation and words: times, matching slots, overlaps, dates; old blocks with no real day are dropped", async () => {
  const lockHelper = require("../src/helpers/lock.helper");
  const realLock = lockHelper.withNamedLock;
  lockHelper.withNamedLock = async (_k, _b, work) => work();
  const sentToApp = [];
  appCalendar.createCalendarHelper = async (data) => {
    sentToApp.push(data);
    return { status: "1", type: "update_calendar" };
  };
  try {
    const cases = [
      [{ working_hours: { start_time: { Monday: ["25:00 AM"] }, end_time: { Monday: ["5:30 PM"] } } }, 'start_time slot must be a valid time like "8:00 AM"'],
      [{ working_hours: { start_time: { Monday: ["7:00 AM", "1:00 PM"] }, end_time: { Monday: ["5:30 PM"] } } }, "start_time and end_time slots must match for Monday"],
      [{ working_hours: { start_time: { Monday: ["7:00 AM", "9:00 AM"] }, end_time: { Monday: ["10:00 AM", "11:00 AM"] } } }, "Time slots for Monday cannot overlap"],
      [{ working_hours: { start_time: { Monday: ["5:00 PM"] }, end_time: { Monday: ["7:00 AM"] } } }, null],
      [{ first_available_date: "2026-02-30" }, "first_available_date must be a valid date (YYYY-MM-DD)"],
      [{ special_working_hours: [{ specialdate: "2026-12-01", start_time: "10:00 AM", end_time: "9:00 AM", mark_as_close: 0 }] }, "Special hours end time must be after the start time"],
    ];
    for (const [body, message] of cases) {
      const r = await calendar.save(511, body, { id: 1, user: { id: 1 } });
      if (message) {
        assert.equal(r.code, 400, JSON.stringify(body));
        assert.equal(r.message, message);
      }
    }
    sentToApp.length = 0;
    const r = await calendar.save(511, { working_hours: JSON.stringify(HOURS), special_working_hours: [{ specialdate: "--31072026", allday: "1" }, { specialdate: "2026-12-01", start_time: "9.30am", end_time: "1pm", allday: "1" }] }, { id: 1, user: { id: 1 } });
    assert.equal(r.status, "1", r.message);
    assert.deepEqual(sentToApp[0].special_working_hours, [{ specialdate: "2026-12-01", start_time: "9:30 AM", end_time: "1:00 PM", allday: "1" }], "the undated old block is dropped and old time spellings are read, as in the app (BUG-2764)");
    assert.equal(sentToApp[0].user_id, 990000804, "the app's code runs as the host, whose row it is");
    assert.deepEqual(sentToApp[0].working_hours, HOURS, "a JSON string is read like the app reads it");
  } finally {
    lockHelper.withNamedLock = realLock;
  }
});

test("the stand-ins: logs name the admin (never the host), no email for the live moment", async () => {
  const written = [];
  const realWrite = manage.writeSpaceLog;
  const realActivity = log.writeActivity;
  const realStamp = manage.stampLiveDate;
  manage.writeSpaceLog = async (x) => written.push({ kind: "space", ...x });
  log.writeActivity = async (x) => written.push({ kind: "site", ...x });
  manage.stampLiveDate = async () => true;
  try {
    const admin = { id: 1641, user: { id: 1641, firstname: "Proof", lastname: "Admin" } };
    await actor.runAs(admin, async () => {
      await standIns.logSpaceActivity({ spaceId: 511, userId: 990000804, action: "calendar_update", before: { a: 1 }, after: { a: 2 } });
      await standIns.saveSpaceLog({ log_type: "Space Calender Updated", job_id: 300511, space_name: "Free range", user_id: 990000804, user_name: "Host Name", save_old_data: { a: 1 }, save_new_data: { a: 2 } });
    });
    assert.equal(written[0].admin.id, 1641, "the space log names the admin");
    assert.equal(written[0].action, "CALENDAR_UPDATE");
    assert.deepEqual(written[0].changes, [{ old: { a: 1 }, new: { a: 2 } }]);
    assert.equal(written[1].user.id, 1641);
    assert.equal(written[1].description, "Admin Proof Admin updated the calendar for Free range");
    assert.equal(written[1].jobId, 300511);
    assert.deepEqual(await standIns.markSpaceLiveIfReady(511), { marked: true });
  } finally {
    manage.writeSpaceLog = realWrite;
    log.writeActivity = realActivity;
    manage.stampLiveDate = realStamp;
  }
});

test("the space's bookings: filters validated in plain words, reaching the query unchanged", async () => {
  const spaceBookings = require("../src/modules/spaces/calendar/calendar.bookings");
  const real = spaceBookings.list;
  const seen = [];
  spaceBookings.list = async (id, q) => (seen.push([id, q]), { status: "1", code: 200, type: "ok", message: "ok", data: { rows: [] } });
  try {
    const viewer = await as(3);
    assert.equal((await viewer.get("/api/spaces/511/calendar/bookings?when=past&status=3&status=4&from=2025-01-01&to=2025-12-31&search=500290&page=2&per_page=50")).status, 200);
    assert.deepEqual(seen[0], [511, { when: "past", status: ["3", "4"], from: "2025-01-01", to: "2025-12-31", search: "500290", page: 2, per_page: 50 }]);
    await viewer.get("/api/spaces/511/calendar/bookings");
    assert.deepEqual(seen[1][1], { when: "upcoming", page: 1, per_page: 25 }, "defaults: upcoming, page 1 of 25");
    for (const [qs, message] of [
      ["when=tomorrow", "Show must be upcoming, past or all."],
      ["status=2", "Status must be upcoming, cancelled or completed."],
      ["from=2026-02-30", null],
      ["from=2026-03-01&to=2026-02-01", "“From” must be on or before “To”."],
      ["search=%3Cb%3E", "Search can't contain < or >."],
      ["per_page=20", "Rows per page must be 10, 25, 50 or 100."],
    ]) {
      const res = await viewer.get(`/api/spaces/511/calendar/bookings?${qs}`);
      assert.equal(res.status, 400, qs);
      if (message) assert.equal(res.body.message, message);
    }
    assert.equal((await request(app).get("/api/spaces/511/calendar/bookings")).status, 401);
  } finally {
    spaceBookings.list = real;
  }
});

test("the month view: one real month, read with spaces.view", async () => {
  const spaceBookings = require("../src/modules/spaces/calendar/calendar.bookings");
  const real = spaceBookings.month;
  const seen = [];
  spaceBookings.month = async (id, m) => (seen.push([id, m]), { status: "1", code: 200, type: "ok", message: "ok", data: { month: m, days: [] } });
  try {
    const viewer = await as(3);
    assert.equal((await viewer.get("/api/spaces/511/calendar/month?month=2026-11")).status, 200);
    assert.deepEqual(seen[0], [511, "2026-11"]);
    for (const m of ["2026-13", "2026-1", "26-11", "2026-11-01", ""]) {
      const res = await viewer.get(`/api/spaces/511/calendar/month?month=${m}`);
      assert.equal(res.status, 400, m);
    }
    assert.equal((await viewer.get("/api/spaces/511/calendar/month")).body.message, "Choose a month.");
  } finally {
    spaceBookings.month = real;
  }
});
