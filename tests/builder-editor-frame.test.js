const { test } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const app = require("../src/bootstrap/app");
const session = require("../src/modules/auth/auth.session");
const versions = require("../src/modules/builder/builder.versions");

test("opening a block page supplies the configured visitor frame independently of a preview ticket", async (t) => {
  const original = process.env.FRONTEND_BASE_URL;
  t.after(() => {
    if (original === undefined) delete process.env.FRONTEND_BASE_URL;
    else process.env.FRONTEND_BASE_URL = original;
  });
  t.mock.method(session, "resolveSession", async () => ({ ok: true, admin: { id: 1, permissions: ["builder.view"] } }));
  t.mock.method(versions, "open", async () => ({ status: "1", type: "builder_entry", message: "Opened.", data: { exists: true, content_type: "blocks" } }));
  const page = () => request(app).get("/api/builder/page/park_guide").set("Authorization", "Bearer viewer").expect(200);
  process.env.FRONTEND_BASE_URL = "https://visitor.example.test/app/";
  assert.equal((await page()).body.data.editor_frame_url, "https://visitor.example.test/app/builder-preview?page_frame=1");
  process.env.FRONTEND_BASE_URL = "";
  assert.equal((await page()).body.data.editor_frame_url, null);
});

test("a Saved section and a template open on the same canvas and have no address of their own", async (t) => {
  const original = process.env.FRONTEND_BASE_URL;
  t.after(() => {
    if (original === undefined) delete process.env.FRONTEND_BASE_URL;
    else process.env.FRONTEND_BASE_URL = original;
  });
  process.env.FRONTEND_BASE_URL = "https://visitor.example.test";
  t.mock.method(session, "resolveSession", async () => ({ ok: true, admin: { id: 1, permissions: ["builder.view"] } }));
  let contentType = "blocks";
  t.mock.method(versions, "open", async () => ({ status: "1", type: "builder_entry", message: "Opened.", data: { exists: true, content_type: contentType, address: "/" } }));
  const open = async (kind) => (await request(app).get(`/api/builder/${kind}/park_hours`).set("Authorization", "Bearer viewer").expect(200)).body.data;
  for (const kind of ["saved_section", "template"]) {
    const data = await open(kind);
    assert.equal(data.editor_frame_url, "https://visitor.example.test/builder-preview?page_frame=1");
    assert.equal(data.public_url, null);
  }
  contentType = "definition";
  assert.equal((await open("component")).editor_frame_url, undefined);
});
