// On staging this folder sits inside the web root (/sniff-admin-node/). Its .htaccess has two jobs
// there: hand /api and /health to the Node app on the same machine, and refuse every other file
// in the folder, because without it Apache answered 404 for the API and served the source code.
// The rules are checked as text and by what their patterns match; no web server is started.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { adminPort } = require("../src/config/env");

const FILE = path.join(__dirname, "..", ".htaccess");

/**
 * The lines Apache acts on: comments and blank lines left out.
 *
 * @returns {string[]} The working lines, in file order.
 */
const workingLines = () =>
  fs
    .readFileSync(FILE, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));

/**
 * Splits one RewriteRule line into its three parts.
 *
 * @param {string} line - A working line of the file.
 * @returns {{pattern: string, target: string, flags: string[]} | null} The parts, or null for another directive.
 */
const rewriteRule = (line) => {
  const parts = /^RewriteRule\s+(\S+)\s+(\S+)\s+\[([^\]]+)\]$/.exec(line);
  return parts ? { pattern: parts[1], target: parts[2], flags: parts[3].split(",").map((flag) => flag.trim()) } : null;
};

/**
 * The port the admin API listens on when PORT is not set.
 *
 * @returns {number} The default port.
 */
const defaultPort = () => {
  const saved = process.env.PORT;
  process.env.PORT = "";
  try {
    return adminPort();
  } finally {
    if (saved === undefined) delete process.env.PORT;
    else process.env.PORT = saved;
  }
};

/* Paths are written the way Apache hands them to a rule in this folder: no leading slash. */
const GOES_TO_NODE = ["api", "api/", "api/auth/auth-app", "api/builder/pages/12", "health"];
const STAYS_CLOSED = [
  "",
  "package.json",
  "package-lock.json",
  "src/server.js",
  "src/modules/auth/auth.helper.js",
  ".env",
  ".env.example",
  ".git/HEAD",
  ".htaccess",
  "README.md",
  "scripts/env-tidy.js",
  "tests/auth-signin-qc.test.js",
  "node_modules/express/index.js",
  "media/pdf/invoice/1.pdf",
  "apix",
  "api.js",
  "API/",
  "healthz",
  "health/",
  "xapi/",
];

test("the folder carries its own .htaccess and it switches the rewrite engine on first", () => {
  assert.ok(fs.existsSync(FILE), "node-admin/.htaccess is missing: on staging the API answers 404 and the source is served");
  assert.equal(workingLines()[0], "RewriteEngine On");
});

test("only /api and /health are handed to the Node app, on the port it listens on by default", () => {
  const handOver = rewriteRule(workingLines()[1]);
  assert.ok(handOver, "the second working line is the hand-over rule");
  assert.equal(handOver.target, `http://127.0.0.1:${defaultPort()}/$1`, "this machine only, the API's default port, the path kept");
  assert.ok(handOver.flags.includes("P"), "P hands the request to the Node app");
  assert.ok(handOver.flags.includes("L"), "L stops the refusal rule from seeing an API request");

  const matches = new RegExp(handOver.pattern);
  for (const sent of GOES_TO_NODE) assert.ok(matches.test(sent), `${JSON.stringify(sent)} reaches the Node app`);
  for (const closed of STAYS_CLOSED) assert.ok(!matches.test(closed), `${JSON.stringify(closed)} is not handed to the Node app`);
});

test("every other path in the folder is refused, and no further rule can open one", () => {
  const lines = workingLines();
  assert.equal(lines.length, 3, "the engine, the hand-over and the refusal - nothing else");
  const refusal = rewriteRule(lines[2]);
  assert.ok(refusal, "the last working line is the refusal rule");
  assert.equal(refusal.pattern, "^", "it matches every path the hand-over did not take");
  assert.equal(refusal.target, "-");
  assert.ok(refusal.flags.includes("F"), "F answers 403");
});

test("the rules are not wrapped in IfModule: without the rewrite module the folder fails closed, not open", () => {
  assert.doesNotMatch(fs.readFileSync(FILE, "utf8").replace(/^\s*#.*$/gm, ""), /IfModule/i);
});
