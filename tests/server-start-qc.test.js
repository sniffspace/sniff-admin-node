// Start-up failures must explain themselves. BUG: a second copy of the API (nodemon restarting
// while `npm start` already holds the port) died with a raw "uncaught exception ... EADDRINUSE"
// stack, so the owner saw only "[nodemon] app crashed" and every admin screen answered
// "Something went wrong" with nothing saying why.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { listenProblem } = require("../src/config/env");

const SERVER_FILE = path.join(__dirname, "..", "src", "server.js");

test("a taken port is explained in plain words, naming the port and the other copy", () => {
  const error = Object.assign(new Error("listen EADDRINUSE: address already in use :::3004"), { code: "EADDRINUSE" });
  const message = listenProblem(error, 3004);
  assert.match(message, /3004/);
  assert.match(message, /already (in use|running)/i);
  assert.match(message, /PORT/, "it must say how to choose another port");
  assert.doesNotMatch(message, /EADDRINUSE|at Server|node:net/, "no driver code or stack frames in the operator's message");
});

test("a port this user may not open is explained separately", () => {
  const error = Object.assign(new Error("listen EACCES: permission denied 0.0.0.0:80"), { code: "EACCES" });
  const message = listenProblem(error, 80);
  assert.match(message, /80/);
  assert.match(message, /not allowed|permission/i);
  assert.doesNotMatch(message, /already/i, "a refused port is not a busy port");
});

test("any other listen failure keeps the server's own words, so nothing is hidden", () => {
  const error = Object.assign(new Error("listen ENOTFOUND: no such host"), { code: "ENOTFOUND" });
  const message = listenProblem(error, 3004);
  assert.match(message, /no such host/);
  assert.match(message, /3004/);
});

test("a failure with no message at all still names the port", () => {
  assert.match(listenProblem(undefined, 3004), /3004/);
  assert.match(listenProblem(null, 3004), /3004/);
});

test("server.js handles the listen error itself instead of leaving it to the uncaught handler", () => {
  const source = fs.readFileSync(SERVER_FILE, "utf8");
  assert.match(source, /server\.on\(\s*["']error["']/, "the HTTP server needs its own error handler");
  assert.ok(source.indexOf("server.on(\"error\"") < source.indexOf("server.listen("),
    "the handler must be attached before listen, or the first failure is still uncaught");
  assert.match(source, /listenProblem/, "it must print the plain-words explanation");
});
