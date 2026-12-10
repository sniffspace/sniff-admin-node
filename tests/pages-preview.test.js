// Page manager (owner, 2026-12-08): the admin's preview is the app's own page. The admin gives the
// app a ticket for the page's saved draft; sniff-node (GET /api/page-preview/:key) works out the
// same ticket from the same draft row and only then lays the draft. Pure functions: no database.
const { test } = require("node:test");
const assert = require("node:assert/strict");

const preview = require("../src/modules/pages/pages.preview");

test("the ticket is pinned to the value sniff-node checks", () => {
  const row = { screen_key: "about", version: 3, revision: 2, edits: "[]" };
  // The same value is pinned in sniff-node's tests (page-preview-qc.test.js).
  assert.equal(preview.previewTicket(row), "778f80810b23e8b44190f421381d5917");
});

test("every save, version and change gives another ticket", () => {
  const row = { screen_key: "about", version: 3, revision: 2, edits: "[]" };
  const tickets = new Set([
    preview.previewTicket(row),
    preview.previewTicket({ ...row, revision: 3 }),
    preview.previewTicket({ ...row, version: 4 }),
    preview.previewTicket({ ...row, screen_key: "our_pack" }),
    preview.previewTicket({ ...row, edits: "[{\"path\":\"page/mobile_header_title\"}]" }),
  ]);
  assert.equal(tickets.size, 5);
});

test("the links open the app's own page: the live one, and the draft with its ticket", () => {
  const draft = { version: 3, revision: 2, edits: "[]" };
  const links = preview.previewLinks("http://localhost:8081/", { key: "about", path: "/about-us" }, draft);
  assert.equal(links.app_url, "http://localhost:8081/about-us");
  assert.equal(links.ticket, "778f80810b23e8b44190f421381d5917");
  assert.equal(links.draft_url, "http://localhost:8081/about-us?page_preview=778f80810b23e8b44190f421381d5917");
});

test("no draft: the live page only; no app address, or one that is not a web address: no links", () => {
  assert.deepEqual(preview.previewLinks("https://www.sniffspace.com.au", { key: "about", path: "/about-us" }, null), {
    app_url: "https://www.sniffspace.com.au/about-us",
    draft_url: null,
    ticket: null,
  });
  for (const base of ["", undefined, "javascript:alert(1)", "ftp://example.com", "not a url"]) {
    const links = preview.previewLinks(base, { key: "about", path: "/about-us" }, { version: 1, revision: 1, edits: "[]" });
    assert.equal(links.app_url, null, String(base));
    assert.equal(links.draft_url, null, String(base));
  }
});
