const { test } = require("node:test");
const assert = require("node:assert/strict");
const { limitedRead } = require("../src/middlewares/overview-read.middleware");

/**
 * Captures only the response fields used by the capacity guard.
 * @returns {object} Chainable Express response substitute.
 */
function capture() {
  return {
    headers: {},
    setHeader(key, value) { this.headers[key] = value; },
    status(value) { this.statusCode = value; return this; },
    json(value) { this.body = value; return value; },
  };
}

test("rapid filters refuse excess work before a DB call and release slots only when work finishes", async () => {
  const { promise, resolve } = Promise.withResolvers();
  let starts = 0;
  const list = limitedRead("users", () => { starts++; return promise; });
  const held = [list({}, capture()), list({}, capture())];
  const replies = Array.from({ length: 50 }, capture);
  try {
    await Promise.all(replies.map(res => list({}, res)));
    assert.equal(starts, 2);
    for (const res of replies) {
      assert.equal(res.statusCode, 429);
      assert.equal(res.headers["Retry-After"], "2");
      assert.equal(res.body.success, "0");
      assert.equal(res.body.type, "overview_busy");
    }
    assert.equal(await limitedRead("visits", async () => 42)({}, capture()), 42);
  } finally {
    resolve();
    await Promise.all(held);
  }
  await list({}, capture());
  assert.equal(starts, 3);
});

test("a failed export cannot permanently block exports or bypass the validated route", async () => {
  const read = limitedRead("export", async req => {
    if (!req.validQuery) throw new Error("read failed");
    return req.validQuery.search;
  });
  await assert.rejects(read({}, capture()), /read failed/);
  assert.equal(await read({ validQuery: { search: "TEST" } }, capture()), "TEST");
});
