// Page builder P2.1b (owner's go, 9 December 2026), design 9.3 and scenario LG5: a page too large for one
// request is sent in parts. The editor says how many parts there are, the page's size in UTF-8 bytes and its
// SHA-256; sends each part (up to 4 MB) as often as it needs to; then asks to finish. Only then are the parts
// joined and checked against what was declared (builder.content.js joinParts) and saved as ONE draft, through
// the same path as PUT draft. Until then nothing is in the database.
//
// Parts wait in a folder on the server's own disk, one folder per upload named by a random id, so every
// node-admin process on the machine sees them and a restart loses nothing. An upload belongs to the admin who
// started it and to its entry: for anyone or anything else it does not exist. It waits 30 minutes after its
// last part, and a start clears every upload that has run out of time (there is no cron). An admin may have 3
// uploads waiting and the server 20, so the folder never holds much more than 240 MB.
// Finishing renames the upload's folder first. A rename is atomic, so two finishes at the same moment save
// once and no part can change while it is being saved; a save that is refused puts the folder back, so the
// editor can finish again without sending the page again.
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { PART_BYTES, joinParts } = require("./builder.content");

const TTL_MS = 30 * 60 * 1000;
const DEFAULT_LIMITS = Object.freeze({ perAdmin: 3, total: 20 });
const ID = /^[0-9a-f]{32}$/;
const PART_FILE = /^(\d{1,3})\.part$/;
const CLAIMED = ".claimed";
const MANIFEST = "manifest.json";
// A rename that the system refuses because something inside is still open (Windows) means "busy", not broken.
const IN_USE = new Set(["EPERM", "EBUSY", "EACCES"]);

let dirForTests = null;
let clockForTests = null;
let limits = DEFAULT_LIMITS;

const root = () => dirForTests || path.join(os.tmpdir(), "sniffspace-builder-parts");
const now = () => (clockForTests ? clockForTests() : Date.now());
const folderOf = (id, claimed = false) => path.join(root(), claimed ? `${id}${CLAIMED}` : id);
const expiresAt = (manifest) => new Date(manifest.touched + TTL_MS).toISOString();
const expired = (manifest) => now() > manifest.touched + TTL_MS;
const isGone = (error) => Boolean(error) && (error.code === "ENOENT" || error.code === "ENOTDIR");
const isOwner = (manifest, owner) => String(manifest.admin_id) === String(owner.adminId) && manifest.kind === owner.kind && manifest.key === owner.key;
const range = (count) => Array.from({ length: count }, (_, i) => i);

/**
 * One answer in the shape the builder controller sends.
 *
 * @param {number} code - The HTTP status.
 * @param {string} type - The answer's type.
 * @param {string} message - What the admin is told.
 * @param {object} [data] - What is sent with it.
 * @returns {{status: string, code: number, type: string, message: string, data: object}} The answer.
 */
const answer = (code, type, message, data = {}) => ({ status: code < 400 ? "1" : "0", code, type, message, data });
const notFound = () => answer(404, "parts_not_found", "This save has run out of time or was not found. Save the page again.");
const busy = () => answer(409, "parts_busy", "This save is already being finished. Wait a moment, then open the page again.");
const invalid = (field, message) => answer(400, "validation", message, { field });

/**
 * Writes a file whole or not at all: into a new name first, then renamed over the old one.
 *
 * @param {string} file - The file to write.
 * @param {string} text - What it holds.
 * @returns {Promise<void>}
 */
async function writeWhole(file, text) {
  const temp = `${file}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  await fs.promises.writeFile(temp, text, { encoding: "utf8", mode: 0o600 });
  await fs.promises.rename(temp, file);
}

/**
 * Reads an upload's description.
 *
 * @param {string} folder - The upload's folder.
 * @returns {Promise<object>} What start() wrote, with the time of the last part.
 */
async function readManifest(folder) {
  return JSON.parse(await fs.promises.readFile(path.join(folder, MANIFEST), "utf8"));
}

/**
 * The upload, when it exists, is the caller's, is for this entry and has not run out of time.
 *
 * @param {{adminId: number, kind: string, key: string}} owner - Who asks, about which entry.
 * @param {string} id - The upload's id (32 lower-case hex characters, checked by the validator).
 * @returns {Promise<({manifest: object}|{refusal: object})>} The upload, or the answer to send instead.
 */
async function find(owner, id) {
  let manifest = null;
  try {
    manifest = await readManifest(folderOf(id));
  } catch (error) {
    if (!isGone(error) && !(error instanceof SyntaxError)) throw error;
  }
  if (manifest) return isOwner(manifest, owner) && !expired(manifest) ? { manifest } : { refusal: notFound() };
  // Its folder is renamed while it is being finished: only its owner is told so.
  const claimed = await readManifest(folderOf(id, true)).catch(() => null);
  return { refusal: claimed && isOwner(claimed, owner) && !expired(claimed) ? busy() : notFound() };
}

/**
 * The parts in an upload's folder, by place, with their size in bytes.
 *
 * @param {string} folder - The upload's folder.
 * @param {number} total - How many parts the upload has.
 * @returns {Promise<Array<{index: number, bytes: number}>>} The parts that have arrived, in order.
 */
async function partsIn(folder, total) {
  const found = [];
  for (const name of await fs.promises.readdir(folder)) {
    const match = PART_FILE.exec(name);
    if (!match || Number(match[1]) >= total) continue;
    found.push({ index: Number(match[1]), bytes: (await fs.promises.stat(path.join(folder, name))).size });
  }
  return found.sort((a, b) => a.index - b.index);
}

/**
 * The answer that tells the editor where an upload stands.
 *
 * @param {string} id - The upload's id.
 * @param {object} manifest - Its description.
 * @param {Array<{index: number}>} arrived - Its parts that have arrived.
 * @param {string} message - What the admin is told.
 * @returns {object} The answer.
 */
function progress(id, manifest, arrived, message) {
  const received = arrived.map((part) => part.index);
  const missing = range(manifest.parts).filter((index) => !received.includes(index));
  return answer(200, "draft_parts", message, { upload_id: id, parts: manifest.parts, received, missing, expires_at: expiresAt(manifest) });
}

/**
 * Clears every upload that has run out of time, and lists the ones still waiting. Only folders named like
 * an upload are ever looked at or removed.
 *
 * @returns {Promise<Array<{id: string, claimed: boolean, manifest: object}>>} The uploads still waiting.
 */
async function sweep() {
  let names;
  try {
    names = await fs.promises.readdir(root());
  } catch (error) {
    if (isGone(error)) return [];
    throw error;
  }
  const waiting = [];
  for (const name of names) {
    const claimed = name.endsWith(CLAIMED);
    const id = claimed ? name.slice(0, -CLAIMED.length) : name;
    if (!ID.test(id)) continue;
    const folder = path.join(root(), name);
    const manifest = await readManifest(folder).catch(() => null);
    if (manifest && !expired(manifest)) {
      waiting.push({ id, claimed, manifest });
      continue;
    }
    // A folder with no description yet may be one another start is still writing: give it the same time.
    if (!manifest) {
      const made = await fs.promises.stat(folder).catch(() => null);
      if (made && now() - made.mtimeMs <= TTL_MS) continue;
    }
    await fs.promises.rm(folder, { recursive: true, force: true });
  }
  return waiting;
}

/**
 * Starts an upload. Any upload this admin left waiting for the same entry is replaced.
 *
 * @param {{adminId: number, kind: string, key: string}} owner - Who sends, for which entry.
 * @param {{parts: number, bytes: number, hash: string}} declared - Checked by the validator: 1 to 200 parts,
 *   1 byte to 12 MB, a SHA-256 in lower-case hex.
 * @returns {Promise<object>} The answer: 200 with the upload's id, 400, 429 (this admin's limit) or 503
 *   (the server's limit).
 */
async function start(owner, declared) {
  const { parts, bytes, hash } = declared;
  if (bytes < parts) return invalid("parts", "Each part must hold some of the page: send it in fewer parts.");
  const least = Math.ceil(bytes / PART_BYTES);
  if (parts < least) return invalid("parts", `A page of this size needs at least ${least} parts of 4 MB.`);
  await fs.promises.mkdir(root(), { recursive: true, mode: 0o700 });
  const waiting = [];
  for (const item of await sweep()) {
    if (!item.claimed && isOwner(item.manifest, owner)) await fs.promises.rm(folderOf(item.id), { recursive: true, force: true });
    else waiting.push(item);
  }
  if (waiting.filter((item) => String(item.manifest.admin_id) === String(owner.adminId)).length >= limits.perAdmin) {
    return answer(429, "parts_limit", `You already have ${limits.perAdmin} large saves waiting. Finish or cancel one first.`);
  }
  if (waiting.length >= limits.total) return answer(503, "parts_full", "Too many large saves are waiting on the server right now. Try again in a few minutes.");
  const id = crypto.randomBytes(16).toString("hex");
  const touched = now();
  const manifest = { admin_id: owner.adminId, kind: owner.kind, key: owner.key, parts, bytes, hash, created: touched, touched };
  await fs.promises.mkdir(folderOf(id), { mode: 0o700 });
  await writeWhole(path.join(folderOf(id), MANIFEST), JSON.stringify(manifest));
  return answer(200, "draft_parts", "Ready for the page's parts.", { upload_id: id, parts, part_bytes: PART_BYTES, expires_at: expiresAt(manifest) });
}

/**
 * Keeps one part. Sending a part again replaces it.
 *
 * @param {{adminId: number, kind: string, key: string}} owner - Who sends, for which entry.
 * @param {string} id - The upload's id.
 * @param {number} index - The part's place, from 0.
 * @param {string} text - The part.
 * @returns {Promise<object>} The answer: 200 with the parts received and missing, 400, 404 or 409.
 */
async function receive(owner, id, index, text) {
  const found = await find(owner, id);
  if (found.refusal) return found.refusal;
  const { manifest } = found;
  if (index >= manifest.parts) return invalid("index", `This save has ${manifest.parts} parts, so there is no part ${index + 1}.`);
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > PART_BYTES) return invalid("text", "A part can be up to 4 MB.");
  const folder = folderOf(id);
  try {
    const others = (await partsIn(folder, manifest.parts)).filter((part) => part.index !== index).reduce((sum, part) => sum + part.bytes, 0);
    if (others + bytes > manifest.bytes) return invalid("text", "These parts are larger than the page you said you would send. Start the save again.");
    await writeWhole(path.join(folder, `${index}.part`), text);
    const touched = { ...manifest, touched: now() };
    await writeWhole(path.join(folder, MANIFEST), JSON.stringify(touched));
    return progress(id, touched, await partsIn(folder, manifest.parts), `Part ${index + 1} of ${manifest.parts} received.`);
  } catch (error) {
    // The folder was renamed or cleared while this part was being kept.
    if (!isGone(error)) throw error;
    return (await find(owner, id)).refusal || notFound();
  }
}

/**
 * Where an upload stands: the parts received and missing, and when it runs out of time.
 *
 * @param {{adminId: number, kind: string, key: string}} owner - Who asks, about which entry.
 * @param {string} id - The upload's id.
 * @returns {Promise<object>} The answer: 200, 404 or 409.
 */
async function status(owner, id) {
  const found = await find(owner, id);
  if (found.refusal) return found.refusal;
  try {
    const arrived = await partsIn(folderOf(id), found.manifest.parts);
    const left = found.manifest.parts - arrived.length;
    return progress(id, found.manifest, arrived, left ? `Waiting for ${left} of ${found.manifest.parts} parts.` : "Every part has arrived: finish the save.");
  } catch (error) {
    if (!isGone(error)) throw error;
    return (await find(owner, id)).refusal || notFound();
  }
}

/**
 * Joins the parts and saves them as the draft, once.
 *
 * @param {{adminId: number, kind: string, key: string}} owner - Who sends, for which entry.
 * @param {string} id - The upload's id.
 * @param {(content: object) => Promise<object>} save - The draft save (the same as PUT draft), given the
 *   joined page; answers in the builder's shape.
 * @returns {Promise<object>} The save's answer; or 404, 409 (being finished, or parts missing, listed in
 *   `missing`) or 400 (the parts can never make the page; the upload is gone).
 */
async function finish(owner, id, save) {
  const found = await find(owner, id);
  if (found.refusal) return found.refusal;
  const claimed = folderOf(id, true);
  try {
    await fs.promises.rename(folderOf(id), claimed);
  } catch (error) {
    if (IN_USE.has(error.code)) return busy();
    if (!isGone(error)) throw error;
    return (await find(owner, id)).refusal || notFound();
  }
  let keep = true;
  try {
    const manifest = await readManifest(claimed);
    // Its 30 minutes start again while it is finished, so a start elsewhere cannot clear it as run out of time.
    await writeWhole(path.join(claimed, MANIFEST), JSON.stringify({ ...manifest, touched: now() }));
    const list = [];
    for (const part of await partsIn(claimed, manifest.parts)) {
      list.push({ index: part.index, text: await fs.promises.readFile(path.join(claimed, `${part.index}.part`), "utf8") });
    }
    const joined = joinParts(list, { total: manifest.parts, bytes: manifest.bytes, hash: manifest.hash });
    if (!joined.ok && joined.code === "parts_incomplete") {
      const have = list.map((part) => part.index);
      return answer(409, "parts_incomplete", joined.message, { missing: range(manifest.parts).filter((index) => !have.includes(index)) });
    }
    if (!joined.ok) {
      keep = false;
      return answer(400, joined.code, joined.message);
    }
    if (!joined.value || typeof joined.value !== "object" || Array.isArray(joined.value)) {
      keep = false;
      return invalid("content", "Send the content as one JSON object.");
    }
    const saved = await save(joined.value);
    if (saved && saved.status === "1") keep = false;
    return saved;
  } finally {
    if (keep) await putBack(id);
    else await fs.promises.rm(claimed, { recursive: true, force: true });
  }
}

/**
 * Gives an upload back after a finish that did not save it, with its time started again.
 *
 * @param {string} id - The upload's id.
 * @returns {Promise<void>}
 */
async function putBack(id) {
  const claimed = folderOf(id, true);
  try {
    const manifest = await readManifest(claimed);
    await writeWhole(path.join(claimed, MANIFEST), JSON.stringify({ ...manifest, touched: now() }));
    await fs.promises.rename(claimed, folderOf(id));
  } catch (error) {
    // Left as it is, it is cleared when its time runs out; the answer already sent stays true.
    console.error(`[builder parts] an upload could not be given back: ${error.code || error.message}`);
  }
}

/**
 * Cancels an upload.
 *
 * @param {{adminId: number, kind: string, key: string}} owner - Who asks, about which entry.
 * @param {string} id - The upload's id.
 * @returns {Promise<object>} The answer: 200, 404 or 409.
 */
async function cancel(owner, id) {
  const found = await find(owner, id);
  if (found.refusal) return found.refusal;
  await fs.promises.rm(folderOf(id), { recursive: true, force: true });
  return answer(200, "draft_parts", "The large save was cancelled.", { upload_id: id });
}

module.exports = {
  TTL_MS,
  DEFAULT_LIMITS,
  start,
  receive,
  status,
  finish,
  cancel,
  sweep,
  /** Test hook: keeps the parts in this folder instead of the system's temporary folder; null puts it back. */
  __setPartsDirForTests(dir) {
    dirForTests = dir || null;
  },
  /** Test hook: replaces the clock with a function answering milliseconds; null puts it back. */
  __setClockForTests(clock) {
    clockForTests = typeof clock === "function" ? clock : null;
  },
  /** Test hook: other limits ({perAdmin, total}); null puts the real ones back. */
  __setLimitsForTests(value) {
    limits = value ? { ...DEFAULT_LIMITS, ...value } : DEFAULT_LIMITS;
  },
};
