// scripts/env-tidy.js decides on TEXT only here - no real .env is read in a test.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { parse, valueOf, format, plan, isCodeFile, checkValues, APPS, sdkKeys, restorable, sendSwitch, readNames, usedNames } = require("../scripts/env-tidy");

const SAMPLE = [
  "# database",
  "DB_HOST=localhost",
  "DB_PASS='p#ss word'",
  "# an old key nobody reads",
  "OLD_THING=1",
  "",
  "MULTI=\"first line",
  "second line\"",
  "ADMIN_AUTH_URL=http://old.example/admin",
  "REPEATED=a",
  "REPEATED=b",
  "",
].join("\r\n");

test("parse: plain, quoted with '#', multi-line quoted values and the file's own line ends", () => {
  const { eol, entries } = parse(SAMPLE);
  assert.equal(eol, "\r\n");
  assert.deepEqual(entries.map((e) => e.key), ["DB_HOST", "DB_PASS", "OLD_THING", "MULTI", "ADMIN_AUTH_URL", "REPEATED", "REPEATED"]);
  assert.equal(valueOf(entries.find((e) => e.key === "DB_PASS").raw), "p#ss word");
  assert.equal(entries.find((e) => e.key === "MULTI").end - entries.find((e) => e.key === "MULTI").start, 1, "the second line belongs to MULTI");
});

test("plan: an unused key goes with its comment, used and set keys stay, a wrong setting is changed, a missing one added", () => {
  const used = new Set(["DB_HOST", "DB_PASS", "MULTI", "REPEATED"]);
  const { text, report } = plan(SAMPLE, { used, set: { ADMIN_AUTH_URL: "http://localhost/auth/admin", NEW_KEY: "x y" }, lastWins: true });
  assert.deepEqual(report.removedUnused, ["OLD_THING"]);
  assert.deepEqual(report.changed, ["ADMIN_AUTH_URL"]);
  assert.deepEqual(report.added, ["NEW_KEY"]);
  assert.deepEqual(report.removedDuplicates, ["REPEATED"]);
  assert.ok(!text.includes("OLD_THING") && !text.includes("an old key nobody reads"), "the key and the comment right above it are gone");
  assert.ok(text.includes("DB_PASS='p#ss word'"), "other lines are kept exactly");
  assert.ok(text.includes("MULTI=\"first line\r\nsecond line\""), "a multi-line value is kept whole");
  assert.ok(text.includes("ADMIN_AUTH_URL=http://localhost/auth/admin"));
  assert.ok(text.includes("NEW_KEY='x y'"));
  assert.ok(text.includes("\r\n") && !/[^\r]\n/.test(text), "CRLF stays CRLF");
});

test("plan: the value that wins a repeated key is kept the way each reader picks it (dotenv last, Laravel first)", () => {
  const used = new Set(["REPEATED"]);
  const node = plan("REPEATED=a\nREPEATED=b\n", { used, set: {}, lastWins: true }).text;
  const laravel = plan("REPEATED=a\nREPEATED=b\n", { used, set: {}, lastWins: false }).text;
  assert.equal(node.trim(), "REPEATED=b");
  assert.equal(laravel.trim(), "REPEATED=a");
});

test("plan: a setting that is already right is left as it is; a null setting (key not found) changes nothing", () => {
  const { text, report } = plan("ADMIN_AUTH_URL=\"http://localhost/auth/admin\"\nAUTH_APP_CRYPTO_KEY=old\n", {
    used: new Set(),
    set: { ADMIN_AUTH_URL: "http://localhost/auth/admin", AUTH_APP_CRYPTO_KEY: null },
    lastWins: true,
  });
  assert.deepEqual(report.unchanged, ["ADMIN_AUTH_URL"]);
  assert.deepEqual(report.removedUnused, [], "a key named in the settings is never treated as unused");
  assert.equal(text, "ADMIN_AUTH_URL=\"http://localhost/auth/admin\"\nAUTH_APP_CRYPTO_KEY=old\n");
});

test("the report names keys only - no value ever appears in it", () => {
  const { report } = plan("SECRET_ONE=hunter2\nKEEP=abc\n", { used: new Set(["KEEP"]), set: { NEW: "s3cr3t-value" }, lastWins: true });
  const shown = JSON.stringify(report);
  for (const value of ["hunter2", "abc", "s3cr3t-value"]) assert.ok(!shown.includes(value), value);
});

test("format: a value every reader reads back unchanged", () => {
  assert.equal(format("http://localhost:5173/auth/callback"), "http://localhost:5173/auth/callback");
  assert.equal(format("a b#c"), "'a b#c'");
  assert.equal(format("$NOT_A_VARIABLE"), "'$NOT_A_VARIABLE'", "single quotes: Laravel does not expand $ inside them");
  assert.equal(format("it's"), "\"it's\"");
});

test("plan: a key Node or its libraries read by themselves (TZ, NODE_OPTIONS, proxies) is never removed as unused", () => {
  const text = ["TZ=Australia/Sydney", "NODE_OPTIONS=--max-old-space-size=2048", "HTTPS_PROXY=http://proxy.local:8080", "NODE_PATH=./lib", "VIPS_CONCURRENCY=2", "SHARP_IGNORE_GLOBAL_LIBVIPS=1", "DOTENV_KEY=x", "REALLY_OLD=1", ""].join("\n");
  const { report } = plan(text, { used: new Set(), set: {}, lastWins: true });
  assert.deepEqual(report.removedUnused, ["REALLY_OLD"]);
});

test("isCodeFile: a type declaration (.d.ts) is not a use - only code that reads the key keeps it", () => {
  assert.equal(isCodeFile("src/vite-env.d.ts"), false, "declaring VITE_X in vite-env.d.ts does not read it");
  assert.equal(isCodeFile("src/lib/http.ts"), true);
  assert.equal(isCodeFile("src/app/routes.tsx"), true);
  assert.equal(isCodeFile("config/app.php"), true);
  assert.equal(isCodeFile("artisan"), true);
  assert.equal(isCodeFile("public/logo.png"), false);
});

test("checkValues: names only - a required key that is empty, an address that is not one, a folder that does not exist", () => {
  const text = [
    "DB_HOST=",
    "LARAVEL_BASE_URL=localhost/laravel",
    "ADMIN_AUTH_URL=http://localhost/auth/admin",
    "VITE_API_URL=/api",
    "INVOICE_PDF_DIR=D:/nowhere/invoices",
    "MEDIA_DIR=media",
    "SECRET_KEY=hunter2",
  ].join("\n");
  const exists = (p) => p.split(String.fromCharCode(92)).join("/").endsWith("/app/media");
  const got = checkValues(text, { required: ["DB_HOST", "DB_NAME", "SECRET_KEY"], baseDir: "/app", exists });
  assert.deepEqual(got.requiredEmpty, ["DB_HOST", "DB_NAME"]);
  assert.deepEqual(got.badAddress, ["LARAVEL_BASE_URL"], "/api is a path on the same site, not a bad address");
  assert.deepEqual(got.missingFolder, ["INVOICE_PDF_DIR"], "a relative folder is read from the app's own folder");
  assert.ok(!JSON.stringify(got).includes("hunter2") && !JSON.stringify(got).includes("nowhere"), "no value is ever reported");
});

test("the settings written: node-admin and react-admin point at the SniffSpace sign-in page, react-admin at its own API through the dev proxy", () => {
  const byName = Object.fromEntries(APPS().map((a) => [a.name, a]));
  assert.equal(byName["node-admin"].set.ADMIN_AUTH_URL, "http://localhost/2026/sniff-admin/sniff-new-authentication/admin");
  assert.equal(byName["react-admin"].set.VITE_ADMIN_AUTH_URL, byName["node-admin"].set.ADMIN_AUTH_URL);
  assert.equal(byName["react-admin"].set.VITE_API_URL, "/api", "the browser calls /api on its own origin; Vite forwards it");
  assert.equal(byName["react-admin"].set.VITE_DEV_API_PROXY, "http://localhost:3004", "where node-admin listens");
  assert.equal(byName["sniff-new-authentication"].set.NEW_ADMIN_RETURN_URL, "http://localhost:5173/auth/callback");
});

test("sdkKeys: an installed AWS SDK reads its own keys (never named in our code) - they are kept", () => {
  const withSdk = sdkKeys('{ "dependencies": { "@aws-sdk/client-s3": "^3.1101.0" } }');
  for (const k of ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_PROFILE"]) assert.ok(withSdk.includes(k), k);
  assert.deepEqual(sdkKeys('{ "dependencies": { "express": "^4" } }'), [], "no SDK, nothing extra kept");
  const { report } = plan(["AWS_ACCESS_KEY_ID=a", "AWS_SECRET_ACCESS_KEY=b", "OLD=1", ""].join("\n"), { used: new Set(withSdk), set: {}, lastWins: true });
  assert.deepEqual(report.removedUnused, ["OLD"]);
});

test("restorable: a key the last backup had, that the rules now keep, but the file lacks - put back exactly as it was", () => {
  const backup = ["AWS_ACCESS_KEY_ID=AKIA-OLD", "AWS_SECRET_ACCESS_KEY='s#cret value'", "MAIL_HOST=smtp.example", "KEEP=1", "DUP=first", "DUP=second", "lower_case=x", ""].join("\n");
  const current = "KEEP=1\n";
  const used = new Set(["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "KEEP", "DUP"]);
  const got = restorable(current, backup, { used, lastWins: true });
  assert.deepEqual(got.map((e) => e.key), ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "DUP"], "an unused key (MAIL_HOST) stays out; a lower-case key was never removed");
  assert.equal(got.find((e) => e.key === "AWS_SECRET_ACCESS_KEY").line, "AWS_SECRET_ACCESS_KEY='s#cret value'", "byte for byte, quotes and all");
  assert.equal(got.find((e) => e.key === "DUP").line, "DUP=second", "the value the app was reading (dotenv: the last one)");
  const { text, report } = plan(current, { used, set: {}, lastWins: true, restore: got });
  assert.deepEqual(report.restored, ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "DUP"]);
  assert.ok(text.includes("AWS_SECRET_ACCESS_KEY='s#cret value'"));
  assert.ok(!JSON.stringify(report).includes("s#cret"), "the report names keys only");
});

test("sendSwitch: whether this file lets email, SMS and push leave - missing means blocked, as the code reads it", () => {
  assert.equal(sendSwitch("SNIFFSPACE_BLOCK_ALL_SENDS=1\n"), "on");
  assert.equal(sendSwitch("SNIFFSPACE_BLOCK_ALL_SENDS=0\n"), "off");
  assert.equal(sendSwitch("SNIFFSPACE_BLOCK_ALL_SENDS=0\nSNIFFSPACE_BLOCK_ALL_SENDS=1\n"), "on", "dotenv reads the last one");
  assert.equal(sendSwitch("OTHER=1\n"), "on (not set - the code treats it as on)");
});

test("readNames: only a READ keeps a key - a name in a comment or inside a message does not", () => {
  const code = [
    "// SNIFFSPACE_EMAIL_LOGO_URL comes from sniff-node's .env",
    "/* FRONTEND_URL is the old name */",
    "const a = process.env.BAR_URL;",
    "const b = env.ENV_ALIAS_KEY;",
    "const c = import.meta.env.VITE_THING;",
    "intEnv(\"COMPUTED_MAX\", 3);",
    "const list = ['LISTED_KEY'];",
    "const m = \"Set MESSAGE_ONLY_KEY first\";",
  ].join("\n");
  const got = readNames(code);
  for (const k of ["BAR_URL", "ENV_ALIAS_KEY", "VITE_THING", "COMPUTED_MAX", "LISTED_KEY"]) assert.ok(got.has(k), k);
  for (const k of ["SNIFFSPACE_EMAIL_LOGO_URL", "FRONTEND_URL", "MESSAGE_ONLY_KEY"]) assert.ok(!got.has(k), k);
});

test("strict scan of the REAL code still finds every awkward read (a lost read would delete a key the app needs)", () => {
  const byName = Object.fromEntries(APPS().map((a) => [a.name, a]));
  const node = usedNames(byName["node-admin"].dir, byName["node-admin"].scan, { strict: true });
  /* plain, required-list, computed intEnv, sibling-repos, the env alias in config/env.js */
  for (const k of ["DB_HOST", "ADMIN_SESSION_SECRET", "MAIL_FROM", "SPACE_PHOTO_MIN_COUNT", "SNIFF_NODE_DIR", "OLD_SITE_DIR", "LARAVEL_ALLOW_HTTP", "CORS_ALLOWED_ORIGINS", "AWS_REGION", "AUTH_APP_CRYPTO_KEY"]) assert.ok(node.has(k), k);
  assert.ok(!node.has("SNIFFSPACE_EMAIL_LOGO_URL"), "named only in a copied comment");
  assert.ok(!node.has("HTTP_PROXY"), "this tool's own lists (scripts/env-tidy.js) are not node-admin reading a key");
  const react = usedNames(byName["react-admin"].dir, byName["react-admin"].scan, { strict: true });
  for (const k of ["VITE_API_URL", "VITE_ADMIN_AUTH_URL", "VITE_DEV_API_PROXY", "VITE_DEV_PORT"]) assert.ok(react.has(k), k);
  assert.equal(byName["node-admin"].strict, true);
  assert.equal(byName["react-admin"].strict, true);
  assert.equal(byName["sniff-new-authentication"].strict, false, "Laravel and its vendor/ keep the generous rule");
});
