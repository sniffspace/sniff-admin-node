// Puts the three apps' .env files in order (owner, 2026-11-26: "env me values set kar do properly,
// aur jiski zaroorat nahi wo nikal do"): sets the sign-in page settings (CHANGE-3183) and removes
// keys nothing in that app can read. Run it YOURSELF - it reads the .env files, which the assistant
// is not allowed to:
//   node node-admin/scripts/env-tidy.js            preview: which keys would be added, changed, removed
//   node node-admin/scripts/env-tidy.js --apply    do it; every .env is copied first to
//                                                  sniff-admin/.env-backups/ (outside every repository)
// It prints key NAMES only, never a value.
//
// "Used" is deliberately generous: a key stays when its name appears as a whole word anywhere in that
// app's own files (code, config, views, build files; for Laravel its vendor/ as well). Only a key
// nothing in the app can read is removed. Run it again after a change that stops using a key.
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "../..");
const AUTH_DIR = path.join(ROOT, "sniff-new-authentication");
const SIGN_IN_URL = "http://localhost/2026/sniff-admin/sniff-new-authentication/admin";
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "storage", "tests", "coverage", ".code-review-graph"]);
const TEXT_FILE = /\.(js|cjs|mjs|ts|tsx|json|html|php|env\.example)$/i;
/* Read by Node itself or by its libraries, never named in our code: never removed. */
const ALWAYS_KEEP = new Set(["NODE_ENV", "TZ", "NODE_OPTIONS", "NODE_TLS_REJECT_UNAUTHORIZED", "NODE_EXTRA_CA_CERTS", "UV_THREADPOOL_SIZE", "DEBUG", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"]);
/* ...and whole families: Node (NODE_*), sharp and its libvips (SHARP_*, VIPS_*), dotenv (DOTENV_*). */
const ALWAYS_KEEP_PREFIXES = ["NODE_", "SHARP_", "VIPS_", "DOTENV_"];
const keptAlways = (key) => ALWAYS_KEEP.has(key) || ALWAYS_KEEP_PREFIXES.some((p) => key.startsWith(p));

/** A file whose words count as reading a key. A type declaration (.d.ts) only describes one. */
const isCodeFile = (p) => !/\.d\.ts$/i.test(p) && (TEXT_FILE.test(p) || path.basename(p) === "artisan");

/* SDKs that read their own settings from the environment - never named in our code, so the
   word scan cannot see them. Kept while the app depends on that SDK (node-admin's S3 client
   takes its credentials this way: src/services/s3.service.js). */
const SDK_KEYS = [
  {
    dependency: /"(@aws-sdk\/[^"]+|aws-sdk)"\s*:/,
    keys: ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_PROFILE", "AWS_REGION", "AWS_DEFAULT_REGION", "AWS_CONFIG_FILE", "AWS_SHARED_CREDENTIALS_FILE"],
  },
];
/** The keys the SDKs named in this package.json read by themselves. */
const sdkKeys = (packageJsonText) => SDK_KEYS.filter((s) => s.dependency.test(String(packageJsonText || ""))).flatMap((s) => s.keys);

/** The sign-in page's own CryptoHelper key - read from its source, never printed. */
const authAppKey = () => {
  try {
    const src = fs.readFileSync(path.join(AUTH_DIR, "app/Helpers/CryptoHelper.php"), "utf8");
    const m = src.match(/private static \$key\s*=\s*["']([^"']+)["']/);
    return m ? m[1] : null;
  } catch {
    return null;
  }
};

const APPS = () => [
  {
    name: "node-admin",
    dir: path.join(ROOT, "node-admin"),
    lastWins: true,
    strict: true, // only a real read keeps a key (readNames)
    scan: ["src", "scripts", "package.json", "nodemon.json"],
    set: { ADMIN_AUTH_URL: SIGN_IN_URL, AUTH_APP_CRYPTO_KEY: authAppKey() },
  },
  {
    name: "react-admin",
    dir: path.join(ROOT, "react-admin"),
    lastWins: true,
    strict: true,
    scan: ["src", "vite.config.ts", "index.html", "package.json"],
    /* The browser calls /api on its own address and Vite forwards it to node-admin
       (vite.config.ts), so the API works on whatever port Vite takes. */
    set: { VITE_ADMIN_AUTH_URL: SIGN_IN_URL, VITE_API_URL: "/api", VITE_DEV_API_PROXY: "http://localhost:3004" },
  },
  {
    name: "sniff-new-authentication",
    dir: AUTH_DIR,
    lastWins: false, // Laravel's dotenv keeps the FIRST value of a repeated key
    strict: false, // Laravel and its vendor/ read settings in too many ways: any mention keeps a key
    scan: ["app", "bootstrap", "config", "database", "public", "resources", "routes", "vendor", "index.php", "artisan", "vite.config.js", "package.json", "composer.json"],
    set: {
      APP_URL: "http://localhost/2026/sniff-admin/sniff-new-authentication",
      SESSION_COOKIE: "sniff_admin_auth_session",
      NEW_ADMIN_RETURN_URL: "http://localhost:5173/auth/callback",
    },
  },
];

/* ---------------- reading a .env ---------------- */

const closes = (value, quote) => {
  for (let i = 1; i < value.length; i++) {
    if (quote === '"' && value[i] === "\\") {
      i++;
      continue;
    }
    if (value[i] === quote) return true;
  }
  return false;
};

/** Lines and the assignments in them; a quoted value may run over several lines. */
const parse = (text) => {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const entries = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let end = i;
    const raw = m[2];
    const quote = raw[0];
    if ((quote === '"' || quote === "'") && !closes(raw, quote)) {
      while (end + 1 < lines.length && !lines[end + 1].includes(quote)) end++;
      if (end + 1 < lines.length) end++;
    }
    entries.push({ key: m[1], start: i, end, raw: lines.slice(i, end + 1).join("\n").replace(/^[^=]*=\s*/, "") });
    i = end;
  }
  return { eol, lines, entries };
};

/** The value as the app reads it: quotes removed, an unquoted trailing comment dropped. */
const valueOf = (raw) => {
  const v = String(raw).trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) return v.slice(1, -1);
  return v.replace(/\s+#.*$/, "");
};

/** A value written so every reader (dotenv, Vite, Laravel) reads it back unchanged. */
const format = (value) => {
  const v = String(value);
  if (/^[A-Za-z0-9_./:@+=,-]*$/.test(v)) return v;
  if (!v.includes("'")) return `'${v}'`;
  return `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
};

/* ---------------- deciding ---------------- */

/* How node-admin and react-admin READ a key - checked against both apps' code: process.env.X,
   env.X (process.env passed as a parameter), import.meta.env.X, and a quoted name
   (intEnv("X"), process.env["X"], a list of names). A name only in a comment or inside a
   longer message is not a read. Nothing in either app destructures process.env. */
const READ_PATTERNS = [/\benv\??\.([A-Z_][A-Z0-9_]*)\b/g, /["'`]([A-Z_][A-Z0-9_]*)["'`]/g];
const readNames = (text) => {
  const names = new Set();
  for (const re of READ_PATTERNS) for (const m of String(text).matchAll(re)) names.add(m[1]);
  return names;
};

/**
 * Names the app's files use. strict: only names they READ (readNames); otherwise every
 * whole word anywhere (Laravel and its vendor/ read settings in too many ways).
 */
const usedNames = (dir, scan, { strict = false } = {}) => {
  const names = new Set();
  const read = (file) => {
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      return;
    }
    if (strict) for (const n of readNames(text)) names.add(n);
    else for (const m of text.matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)) names.add(m[0]);
  };
  const walk = (p) => {
    let stat;
    try {
      stat = fs.statSync(p);
    } catch {
      return;
    }
    if (stat.isDirectory()) {
      for (const e of fs.readdirSync(p)) if (!SKIP_DIRS.has(e)) walk(path.join(p, e));
    } else if (isCodeFile(p) && path.resolve(p) !== __filename) read(p); // this tool names every app's keys
  };
  for (const s of scan) walk(path.join(dir, s));
  return names;
};

/**
 * What tidying this text means: the new text and the key NAMES per outcome.
 * `used` = names the app can read; `set` = keys to have with exactly these values (null = leave alone).
 */
const plan = (text, { used, set, lastWins, restore = [] }) => {
  const { eol, lines, entries } = parse(text);
  const byKey = new Map();
  for (const e of entries) {
    if (!byKey.has(e.key)) byKey.set(e.key, []);
    byKey.get(e.key).push(e);
  }
  const drop = new Set();
  const replace = new Map();
  const report = { added: [], changed: [], unchanged: [], removedUnused: [], removedDuplicates: [], restored: [] };
  const dropEntry = (e) => {
    for (let i = e.start; i <= e.end; i++) drop.add(i);
    /* the comment lines written right above it belong to it */
    for (let i = e.start - 1; i >= 0 && /^\s*#/.test(lines[i]); i--) drop.add(i);
  };

  for (const [key, list] of byKey) {
    const keep = lastWins ? list[list.length - 1] : list[0];
    const extra = list.filter((e) => e !== keep);
    if (extra.length) {
      extra.forEach(dropEntry);
      report.removedDuplicates.push(key);
    }
    const wanted = Object.prototype.hasOwnProperty.call(set, key) ? set[key] : undefined;
    if (wanted !== undefined && wanted !== null) {
      if (valueOf(keep.raw) === String(wanted)) report.unchanged.push(key);
      else {
        replace.set(keep.start, { end: keep.end, text: `${key}=${format(wanted)}` });
        report.changed.push(key);
      }
      continue;
    }
    /* A setting we could not work out (null) is left exactly as it is. */
    if (wanted === null) continue;
    const unknownCase = /[a-z]/.test(key);
    if (!unknownCase && !used.has(key) && !keptAlways(key)) {
      dropEntry(keep);
      report.removedUnused.push(key);
    }
  }

  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (replace.has(i)) {
      const r = replace.get(i);
      out.push(r.text);
      i = r.end;
      continue;
    }
    if (!drop.has(i)) out.push(lines[i]);
  }
  const missing = Object.entries(set).filter(([k, v]) => v !== null && v !== undefined && !byKey.has(k));
  if (missing.length) {
    while (out.length && out[out.length - 1].trim() === "") out.pop();
    out.push("", "# Sign-in through the SniffSpace sign-in page (CHANGE-3183)");
    for (const [k, v] of missing) {
      out.push(`${k}=${format(v)}`);
      report.added.push(k);
    }
    out.push("");
  }
  const putBack = restore.filter((r) => !byKey.has(r.key) && !Object.prototype.hasOwnProperty.call(set, r.key));
  if (putBack.length) {
    while (out.length && out[out.length - 1].trim() === "") out.pop();
    out.push("", "# Put back from the last backup by env-tidy: the app (or an SDK it uses) reads these");
    for (const r of putBack) {
      out.push(...r.line.split(/\r?\n/));
      report.restored.push(r.key);
    }
    out.push("");
  }
  return { text: out.join(eol), report };
};

/**
 * Keys the last backup had, that the rules now keep (read by the app, an SDK or Node itself),
 * but the current file lacks. Each comes back exactly as it was written - never printed.
 * A repeated key comes back with the value its reader was using.
 */
const restorable = (currentText, backupText, { used, lastWins }) => {
  const have = new Set(parse(currentText).entries.map((e) => e.key));
  const chosen = new Map();
  for (const e of parse(backupText).entries) if (lastWins || !chosen.has(e.key)) chosen.set(e.key, e);
  const out = [];
  for (const [key, e] of chosen) {
    if (have.has(key) || /[a-z]/.test(key)) continue; // a lower-case key is never removed
    if (!used.has(key) && !keptAlways(key)) continue;
    out.push({ key, line: `${key}=${e.raw}` });
  }
  return out;
};

/** Whether this file lets email, SMS and push leave node-admin (send-guard.service reads it). */
const sendSwitch = (text) => {
  let value = null;
  for (const e of parse(text).entries) if (e.key === "SNIFFSPACE_BLOCK_ALL_SENDS") value = valueOf(e.raw);
  if (value === null) return "on (not set - the code treats it as on)";
  return value.trim() === "1" ? "on" : "off";
};

/**
 * Values that need the owner's eye, by NAME only (a value is never reported):
 * a required key left empty, an *_URL that is not an address (a path such as /api
 * is fine), a *_DIR folder that does not exist (a relative one is read from baseDir).
 */
const checkValues = (text, { required = [], baseDir, exists = fs.existsSync }) => {
  const values = new Map();
  for (const e of parse(text).entries) values.set(e.key, valueOf(e.raw));
  const requiredEmpty = required.filter((k) => String(values.get(k) ?? "").trim() === "");
  const badAddress = [];
  const missingFolder = [];
  for (const [key, value] of values) {
    const v = value.trim();
    if (!v) continue;
    if (/_URL$/.test(key) && !v.startsWith("/")) {
      let protocol = "";
      try {
        protocol = new URL(v).protocol;
      } catch {
        protocol = "";
      }
      if (protocol !== "http:" && protocol !== "https:") badAddress.push(key);
    }
    if (/_DIR$/.test(key) && !exists(path.resolve(baseDir, v))) missingFolder.push(key);
  }
  return { requiredEmpty, badAddress, missingFolder };
};

/** node-admin's own list of keys it cannot start without (src/config/env.js). */
const requiredKeysOf = (app) => {
  if (app.name !== "node-admin") return [];
  try {
    return [...require(path.join(app.dir, "src/config/env")).REQUIRED_KEYS];
  } catch {
    return [];
  }
};

/* ---------------- running ---------------- */

const BACKUPS = path.join(ROOT, ".env-backups");
/** The newest backup this script made of that app's .env (stamps sort by time). */
const newestBackup = (appName) => {
  try {
    const names = fs.readdirSync(BACKUPS).filter((n) => n.startsWith(`${appName}.env.`)).sort();
    return names.length ? path.join(BACKUPS, names[names.length - 1]) : null;
  } catch {
    return null;
  }
};
const readOrEmpty = (file) => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
};

const main = () => {
  const apply = process.argv.includes("--apply");
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  for (const app of APPS()) {
    const file = path.join(app.dir, ".env");
    console.log(`\n== ${app.name}`);
    if (!fs.existsSync(file)) {
      console.log("   no .env here - nothing done");
      continue;
    }
    for (const [k, v] of Object.entries(app.set)) if (v === null) console.log(`   ${k}: could not read it from the sign-in page's CryptoHelper.php - left alone`);
    const before = fs.readFileSync(file, "utf8");
    const used = usedNames(app.dir, app.scan, { strict: app.strict });
    for (const k of sdkKeys(readOrEmpty(path.join(app.dir, "package.json")))) used.add(k);
    const last = newestBackup(app.name);
    const restore = last ? restorable(before, readOrEmpty(last), { used, lastWins: app.lastWins }) : [];
    const { text, report } = plan(before, { used, set: app.set, lastWins: app.lastWins, restore });
    const show = (label, list) => console.log(`   ${label.padEnd(22)} ${list.length ? list.join(", ") : "-"}`);
    show("added", report.added);
    show("changed", report.changed);
    show("already right", report.unchanged);
    show("removed (unused)", report.removedUnused);
    show("removed (repeated)", report.removedDuplicates);
    show("put back from backup", report.restored);
    const checks = checkValues(text, { required: requiredKeysOf(app), baseDir: app.dir });
    show("NEEDS A VALUE", checks.requiredEmpty);
    show("not an address", checks.badAddress);
    show("folder not found", checks.missingFolder);
    if (app.name === "node-admin") console.log(`   ${"send switch".padEnd(22)} ${sendSwitch(text)}`);
    if (!apply) continue;
    if (text === before) {
      console.log("   nothing to write");
      continue;
    }
    const backups = path.join(ROOT, ".env-backups");
    fs.mkdirSync(backups, { recursive: true });
    const backup = path.join(backups, `${app.name}.env.${stamp}`);
    fs.copyFileSync(file, backup);
    fs.writeFileSync(file, text);
    console.log(`   written; the old file is ${path.relative(ROOT, backup)}`);
  }
  console.log(
    apply
      ? "\nDone. Restart node-admin (Ctrl+C, then npm run dev) - it reads .env only when it starts. Vite reloads by itself; the sign-in page reads .env on every request."
      : "\nPreview only. Run again with --apply to write.",
  );
};

if (require.main === module) main();

module.exports = { parse, valueOf, format, plan, usedNames, readNames, isCodeFile, checkValues, APPS, sdkKeys, restorable, sendSwitch };
