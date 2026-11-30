// Space edit QC: the app's field rules and wording with their boundaries, the
// privacy rules (a copy pinned to the app's file), choices where an unchanged old
// value is kept, publish-time required fields, the photo list, who may edit, the
// photo upload (never a real bucket) and only-what-changed. The SQL-backed parts
// are stubbed; the writes are proven on a throwaway database copy (CHANGE log).
const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { SNIFF_NODE_SRC, NOT_FOUND } = require("../scripts/sibling-repos");
const request = require("supertest");

const app = require("../src/bootstrap/app");
const laravel = require("../src/services/laravel.service");
const authHelper = require("../src/modules/auth/auth.helper");
const editing = require("../src/modules/spaces/spaces.edit");
const manage = require("../src/modules/spaces/spaces.manage");
const s3 = require("../src/services/s3.service");
const { sequelize } = require("../src/bootstrap/database");
const { edit: schema } = require("../src/modules/spaces/spaces.edit.validator");
const fakeDb = require("./_fake-db");

const STORED = {
  id: 565, space_id: 300565, userid: 501, isdraft: 0, is_deleted: null, name: "Big Yard", shortdesc: "Fenced paddock", longdesc: "Lots of room", address: "1 Big St", suburb: "Perth", state: "WA", postcode: "6000",
  latitude: "-31.95000000", longitude: "115.86000000", spacesize: 2, spacesizeunit: "2", fencing: "Fully Fenced", fencingtype: "Wore", fencingheight: 0, escape_proof: "", dog_size: "1,3", dogsize: "1",
  activities: ["38", "39"], amenities: [], thingstoconsider: ["50"], space_rules: null, propertyotherpets: 0, propertyotherpetsvisibility: 0, propertyotherpetsdetails: "", propertypeople: 0, propertypeoplevisibility: 0,
  propertypeopledetails: "", suranimals: 0, suranimalsdetails: "", surpeople: 0, surpeopledetails: "", contactlessentry: 1, accessinstructions: "Gate code at the box", booking_instruction: "", hourrate: 15, additional_price: "5.00",
  maxdogs: 4, timeperbooking: "4.0", gap_between_bookings: null, advance_booking_hours: null, host_notification: null,
  photourls: JSON.stringify(["https://cdn.example/501/space/a_main.jpg", "https://cdn.example/501/space/b_main.jpg", "https://old.example/c.jpg", "https://cdn.example/501/space/d_main.jpg", "https://cdn.example/501/space/e_main.jpg", "https://cdn.example/501/space/f_main.jpg"]),
  photothumb: JSON.stringify(["https://cdn.example/501/space/a_thumb.jpg", "https://cdn.example/501/space/b_thumb.jpg", "", "https://cdn.example/501/space/d_thumb.jpg", "https://cdn.example/501/space/e_thumb.jpg", "https://cdn.example/501/space/f_thumb.jpg"]),
  photourls_aws: null, photothumb_aws: null,
};
const LOOKUPS = [
  ...[38, 39, 40].map((id) => ({ id, lookuptype: "spaces-suitable", lookupvalue: `A${id}` })),
  { id: 44, lookuptype: "spaces-amenities", lookupvalue: "Pet shower" },
  { id: 50, lookuptype: "spaces-things-consider", lookupvalue: "Pick up rubbish" },
  ...["Fully Fenced", "Partially Fenced", "No Fence"].map((v, i) => ({ id: 70 + i, lookuptype: "spaces-fencing", lookupvalue: v })),
  ...["Colorbond", "Wooden", "Rural", "Wire"].map((v, i) => ({ id: 56 + i, lookuptype: "spaces-fence-type", lookupvalue: v })),
];
const body = (o = {}) => ({ ...editing.formOf(STORED), ...o });
const validBody = (o = {}) => {
  const { value, error } = schema.validate(body(o), { convert: true });
  if (error) throw new Error(error.details[0].message);
  return value;
};

let db;
const saved = {};
beforeEach(() => {
  authHelper.resetLockouts();
  saved.query = sequelize.query;
  saved.check = laravel.checkEmailPassword;
  saved.load = manage.loadSpace;
  saved.transaction = sequelize.transaction;
  sequelize.query = async (sql) => (/FROM dtm_lookup/.test(sql) ? [LOOKUPS] : [[]]);
  db = fakeDb.install({
    Roll: [
      { id: 1, name: "Administrator", access_level: "all", access_type: "all" },
      { id: 7, name: "Viewer", access_level: "admin", access_type: "selected" },
    ],
    ModuleAction: [{ id: 300, module_key: "mod_adminspace", action: "space_list" }],
    RollAction: [{ roll_id: 7, action_id: 300 }],
    User: [1, 3].map((id) => ({ id, firstname: `F${id}`, lastname: "L***", email: "x", roll_id: id === 1 ? 1 : 7, active: "1", is_deleted: "0", is_2fa_enable: "0", emailverification: "1" })),
  });
  laravel.checkEmailPassword = async (email, password) => {
    const id = Number(/^u(\d+)@t\.example$/.exec(email)?.[1]);
    return id && password === "pw" ? { result: "valid", user: { id, email, lastname: "R" } } : { result: "invalid" };
  };
});
afterEach(() => {
  db.restore();
  sequelize.query = saved.query;
  sequelize.transaction = saved.transaction;
  laravel.checkEmailPassword = saved.check;
});

const as = async (id) => {
  const token = (await request(app).post("/api/auth/sign-in").send({ email: `u${id}@t.example`, password: "pw" })).body.data.token;
  const auth = (r) => r.set("Authorization", `Bearer ${token}`);
  return { put: (url, b) => auth(request(app).put(url)).send(b), get: (url) => auth(request(app).get(url)), post: (url) => auth(request(app).post(url)) };
};

test("the copied privacy rules are the app's, character for character", (t) => {
  const ours = fs.readFileSync(path.join(__dirname, "../src/helpers/privacyContent.rules.js"), "utf8").replace(/\r\n/g, "\n");
  const theirs = path.join(SNIFF_NODE_SRC, "helpers/privacyContent.rules.js");
  if (!fs.existsSync(theirs)) return t.skip(NOT_FOUND);
  assert.equal(ours, fs.readFileSync(theirs, "utf8").replace(/\r\n/g, "\n"), "re-copy sniff-node/src/helpers/privacyContent.rules.js");
});

test("field limits and wording, with the boundaries (N-1 / N / N+1)", () => {
  const msg = (o) => schema.validate(body(o), { convert: true }).error?.details[0].message ?? null;
  assert.equal(msg({ name: "a".repeat(100) }), null);
  assert.equal(msg({ name: "a".repeat(101) }), "Space name cannot be longer than 100 characters.");
  assert.equal(msg({ name: "" }), "Please enter a name for the space.");
  assert.equal(msg({ name: "SniffSpace official" }), "“SniffSpace” is not allowed in a space name. Please choose another name.");
  assert.equal(msg({ shortdesc: "a".repeat(100) }), null);
  assert.equal(msg({ shortdesc: "a".repeat(101) }), "Short description cannot be longer than 100 characters.");
  assert.equal(msg({ longdesc: "a".repeat(5001) }), "Long description cannot be longer than 5000 characters.");
  assert.equal(msg({ longdesc: "Big <yard>" }), "Long description cannot contain the < or > characters.");
  assert.equal(msg({ longdesc: "Great 🐶 yard" }), "Please remove emoji and special symbols - they can't be saved yet.");
  assert.equal(msg({ postcode: "600" }), "Please enter a valid 4-digit Australian postcode.");
  assert.equal(msg({ postcode: "60000" }), "Please enter a valid 4-digit Australian postcode.");
  assert.equal(msg({ state: "XYZ" }), "Please select a state.");
  assert.equal(msg({ latitude: -91 }), "Latitude must be between -90 and 90.");
  assert.equal(msg({ hourrate: 12.5 }), "Price per hour must be a whole dollar amount.");
  assert.equal(msg({ hourrate: 9999 }), null);
  assert.equal(msg({ hourrate: 10000 }), "Price per hour is too large.");
  assert.equal(msg({ hourrate: -1 }), "Price per hour cannot be negative.");
  assert.equal(msg({ additional_price: 4.555 }), "Price for an additional dog can have at most 2 decimal places.");
  assert.equal(msg({ maxdogs: 100 }), "Max dogs allowed per booking cannot be more than 99.");
  assert.equal(msg({ advance_booking_hours: 25 }), "Advance booking hours must be a whole number between 0 and 24.");
  assert.equal(msg({ accessinstructions: "abcde" }), "Access instructions must be at least 6 characters.");
  assert.equal(msg({ accessinstructions: "abcdef" }), null);
  assert.equal(msg({ space_rules: ["a".repeat(121)] }), "Each space rule cannot be longer than 120 characters.");
  assert.equal(msg({ space_rules: Array(31).fill("No smoking") }), "You can add up to 30 space rules.");
  assert.equal(msg({ dog_size: [6] }), "Choose dog sizes from the list.");
  assert.equal(msg({ photos: Array(21).fill({ main: "https://cdn.example/x.jpg", thumb: "" }) }), "A space can have up to 20 photos.");
  assert.equal(msg({ photos: [{ main: "javascript:alert(1)", thumb: "" }] }), "A photo address is not valid.");
  assert.equal(msg({ userid: 9 }), '"userid" is not allowed');
});

test("the stored row decides: unchanged old values are kept, new ones must be today's choices", async () => {
  const kept = await editing.check(STORED, validBody());
  assert.equal(kept.error, undefined, kept.error?.message);
  assert.deepEqual([kept.next.fencingtype, kept.next.fencingheight, kept.next.timeperbooking], ["Wore", 0, "4.0"], "old 'Wore', height 0 and '4.0' stay");
  assert.deepEqual(editing.diff(STORED, kept.next), {}, "nothing changed -> nothing to write");

  const cases = [
    [{ fencingtype: "Steel" }, "Please select a valid fence type."],
    [{ fencing: "Mostly" }, "Please select a valid type of fencing."],
    [{ fencingheight: 2 }, "Please select a fence height from 3 to 7 feet."],
    [{ fencingheight: 8 }, "Please select a fence height from 3 to 7 feet."],
    [{ timeperbooking: "5" }, "Please select a valid max time per single booking (30 min to 4 hours)."],
    [{ gap_between_bookings: 45 }, "Please select 15 or 30 minutes between two bookings."],
    [{ maxdogs: 1 }, "Max dogs allowed per booking must be at least 2."],
    [{ activities: [38, 99] }, "Please choose from the list."],
    [{ spacesizeunit: "acres" }, "Please select a valid size unit."],
  ];
  for (const [o, message] of cases) {
    const r = await editing.check(STORED, validBody(o));
    assert.equal(r.error?.message, message, JSON.stringify(o));
  }
  const fixed = await editing.check(STORED, validBody({ fencingtype: "wire", fencing: "partially fenced", fencingheight: 3, timeperbooking: "0.5", gap_between_bookings: 15 }));
  assert.deepEqual([fixed.next.fencingtype, fixed.next.fencing], ["Wire", "Partially Fenced"], "the lookup's own spelling is stored");
});

test("privacy: a phone number, email or link in a listing is refused with the field's name", async () => {
  for (const [field, value] of [["longdesc", "Call me on 0412 345 678"], ["shortdesc", "Email me at jo@example.com"], ["accessinstructions", "Details at www.example.com/gate"]]) {
    const r = await editing.check(STORED, validBody({ [field]: value }));
    assert.equal(r.error?.code, 400, `${field}: ${value}`);
    assert.equal(r.error?.data.field, field);
  }
  const fine = await editing.check(STORED, validBody({ longdesc: "1300 sqm, open 1300 to 1700" }));
  assert.equal(fine.error, undefined, "ordinary numbers are not phone numbers");
});

test("a published space keeps its required fields and enough photos; an address change needs a place", async () => {
  assert.equal((await editing.check(STORED, validBody({ shortdesc: "" }))).error?.message, "A published space needs a short description.");
  assert.equal((await editing.check(STORED, validBody({ hourrate: null }))).error?.message, "A published space needs the price per hour.");
  assert.equal((await editing.check({ ...STORED, isdraft: 1 }, validBody({ shortdesc: "" }))).error, undefined, "a draft may be incomplete");
  assert.equal((await editing.check({ ...STORED, escape_proof: "" }, validBody({ escape_proof: "" }))).error, undefined);
  const five = editing.formOf(STORED).photos.slice(0, 5);
  assert.equal((await editing.check(STORED, validBody({ photos: five }))).error?.message, "Please keep at least 6 property photos on a published space.");
  const reordered = [...editing.formOf(STORED).photos].reverse();
  const r = await editing.check(STORED, validBody({ photos: reordered }));
  assert.equal(r.error, undefined);
  assert.equal(r.photosChanged, true);
  assert.equal((await editing.check(STORED, validBody({ postcode: "6100" }))).error?.message.startsWith("The address changed"), true);
  assert.equal((await editing.check(STORED, validBody({ postcode: "6100", latitude: -31.9, longitude: 115.9 }))).error, undefined);
  assert.equal((await editing.check(STORED, validBody({ latitude: null }))).error?.message, "Enter both latitude and longitude, or neither.");
});

test("photos: only the space's own, or uploaded here into the host's folder; never twice", async () => {
  const own = editing.formOf(STORED).photos;
  const env = { b: process.env.AWS_S3_BUCKET, r: process.env.AWS_REGION, u: process.env.AWS_S3_PUBLIC_BASE_URL };
  try {
    Object.assign(process.env, { AWS_S3_BUCKET: "bucket", AWS_REGION: "ap-southeast-2", AWS_S3_PUBLIC_BASE_URL: "https://cdn.example" });
    const added = [...own, { main: "https://cdn.example/501/space/new_main.jpg", thumb: "https://cdn.example/501/space/new_thumb.jpg" }];
    assert.equal((await editing.check(STORED, validBody({ photos: added }))).error, undefined);
    const stranger = [...own, { main: "https://cdn.example/777/space/theirs.jpg", thumb: "" }];
    assert.equal((await editing.check(STORED, validBody({ photos: stranger }))).error?.message, "A photo in the list does not belong to this space.");
    const outside = [...own, { main: "https://evil.example/x.jpg", thumb: "" }];
    assert.equal((await editing.check(STORED, validBody({ photos: outside }))).error?.message, "A photo in the list does not belong to this space.");
    assert.equal((await editing.check(STORED, validBody({ photos: [...own, own[0]] }))).error?.message, "The same photo is in the list twice.");
  } finally {
    for (const [k, v] of [["AWS_S3_BUCKET", env.b], ["AWS_REGION", env.r], ["AWS_S3_PUBLIC_BASE_URL", env.u]]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("who may edit, and the upload: one picture, re-encoded, never a real bucket", async () => {
  const viewer = await as(3);
  assert.equal((await viewer.put("/api/spaces/565", body())).status, 403);
  assert.equal((await viewer.get("/api/spaces/565/edit")).status, 403);
  assert.equal((await viewer.post("/api/spaces/565/photos")).status, 403);
  const admin = await as(1);
  manage.loadSpace = async () => ({ ...STORED });
  const lockHelper = require("../src/helpers/lock.helper");
  const realLock = lockHelper.withNamedLock;
  lockHelper.withNamedLock = async (_k, _b, work) => work();
  assert.equal((await admin.put("/api/spaces/565", { ...body(), hourrate: "abc" })).body.message, "Please enter the price per hour.");
  assert.equal((await admin.put("/api/spaces/565", [1, 2])).body.message, "Please check the form.");
  lockHelper.withNamedLock = realLock;
  manage.loadSpace = saved.load;
  assert.equal((await admin.get("/api/spaces/postcode-place?postcode=60")).body.message, "Please enter a valid 4-digit Australian postcode.");

  manage.loadSpace = async () => ({ ...STORED });
  const sent = [];
  s3.setClientForTests({ send: async (cmd) => sent.push(cmd.input.Key) });
  const env = { b: process.env.AWS_S3_BUCKET, r: process.env.AWS_REGION };
  try {
    const none = await editing.uploadPhoto(565, null);
    assert.equal(none.message, "Please choose a photo to upload.");
    const notImage = await editing.uploadPhoto(565, { buffer: Buffer.from("not a picture"), originalname: "x.jpg" });
    assert.equal(notImage.message, "That file is not a picture we can use. Please upload a JPG, PNG or WEBP image.");
    const png = await require("sharp")({ create: { width: 3000, height: 1000, channels: 3, background: "#7a5" } }).png().toBuffer();
    delete process.env.AWS_S3_BUCKET;
    assert.equal((await editing.uploadPhoto(565, { buffer: png, originalname: "yard.png" })).code, 503, "no bucket configured: refused, nothing stored");
    Object.assign(process.env, { AWS_S3_BUCKET: "bucket", AWS_REGION: "ap-southeast-2" });
    const okUpload = await editing.uploadPhoto(565, { buffer: png, originalname: "Back yard!.png" });
    assert.equal(okUpload.status, "1");
    assert.match(sent[0], /^501\/space\/\d+-[0-9a-f]{8}_main_Back_yard\.jpg$/, "the app's key shape, in the host's own folder");
    assert.match(sent[1], /^501\/space\/\d+-[0-9a-f]{8}_thumb_Back_yard\.jpg$/);
  } finally {
    manage.loadSpace = saved.load;
    s3.setClientForTests(null);
    for (const [k, v] of [["AWS_S3_BUCKET", env.b], ["AWS_REGION", env.r]]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("old stored text that breaks today's rules never blocks saving something else; the same text typed new is refused", async () => {
  const OLD = { ...STORED, accessinstructions: "Ring 0412 345 678 at the gate", longdesc: "a".repeat(5200), shortdesc: "Ask the admin" };
  manage.loadSpace = async () => ({ ...OLD });
  const { withNamedLock } = require("../src/helpers/lock.helper");
  const saveCalls = [];
  try {
    /* Run the save up to the database step only: the lock and the transaction are stood in for. */
    const lockHelper = require("../src/helpers/lock.helper");
    const realLock = lockHelper.withNamedLock;
    lockHelper.withNamedLock = async (_k, _b, work) => work();
    sequelize.transaction = async () => ({ rollback: async () => saveCalls.push("rollback"), commit: async () => saveCalls.push("commit") });
    const asStored = { ...editing.formOf(OLD) };
    const r1 = await require("../src/modules/spaces/spaces.edit").update(565, { ...asStored, hourrate: 20 }, { id: 1, user: { id: 1 } });
    assert.notEqual(r1.code, 400, `an unrelated change must not be refused by old text: ${r1.message}`);
    const r2 = await require("../src/modules/spaces/spaces.edit").update(565, { ...asStored, accessinstructions: "Ring 0412 345 679 at the gate" }, { id: 1, user: { id: 1 } });
    assert.equal(r2.code, 400);
    assert.match(r2.message, /^Access instructions: /);
    const r3 = await require("../src/modules/spaces/spaces.edit").update(565, { ...asStored, longdesc: "b".repeat(5001) }, { id: 1, user: { id: 1 } });
    assert.equal(r3.message, "Long description cannot be longer than 5000 characters.");
    const r4 = await require("../src/modules/spaces/spaces.edit").update(565, { ...asStored, shortdesc: "Ask the SniffSpace team" }, { id: 1, user: { id: 1 } });
    assert.equal(r4.message, "“SniffSpace” is not allowed here. Please use different wording.");
    lockHelper.withNamedLock = realLock;
    void withNamedLock;
  } finally {
    manage.loadSpace = saved.load;
  }
});
