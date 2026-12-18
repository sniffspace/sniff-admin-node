// Lays one log entry out for a person investigating it: what was sent, what came back, where it
// came from and what changed - as labelled rows, built here so the screen only renders them.
//
// The stored copies are JSON written by three different writers (the app's API trail, the app's
// own events and the old site), so each is read for what it is and never assumed: text that does
// not parse is screened before it is offered as text.
const { protect, screenText } = require("./logs.diagnostics");

const MAX_ROWS = 150;
const MAX_DEPTH = 6;
const HIDDEN = "[REDACTED]";

const STATUS_WORDS = Object.freeze({
  200: "OK", 201: "Created", 204: "No content", 301: "Moved", 302: "Redirected", 304: "Not changed",
  400: "Bad request", 401: "Not signed in", 403: "Not allowed", 404: "Not found", 405: "Method not allowed",
  409: "Conflict", 413: "Too large", 415: "Unsupported type", 422: "Not valid", 429: "Too many requests",
  500: "Server error", 502: "Bad gateway", 503: "Unavailable", 504: "Timed out",
});

const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/**
 * Reads stored text as JSON when it is JSON.
 *
 * @param {string} text - A stored copy.
 * @returns {*} The parsed value, or undefined when the text is empty or not JSON.
 */
function parse(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed || !/^[[{]/.test(trimmed)) return undefined;
  try { return protect(JSON.parse(trimmed)); } catch { return undefined; }
}

/** One stored value as the words to show, and whether it was empty or hidden when recorded. */
const cell = (value) => {
  if (value === null || value === undefined || value === "") return { value: "", state: "empty" };
  if (value === HIDDEN) return { value: "Hidden when it was recorded", state: "hidden" };
  if (typeof value === "boolean") return { value: value ? "true" : "false", state: "" };
  return { value: String(value), state: "" };
};

/**
 * Flattens a stored object into named rows, one per value, nested names joined with dots.
 *
 * @param {*} value - A parsed stored value.
 * @param {string} [name=""] - The name built so far.
 * @param {object[]} [out=[]] - The rows collected so far.
 * @param {number} [depth=0] - How deep the value sits.
 * @param {number} [limit] - Maximum rows before the extra truncation marker.
 * @returns {object[]} Named display values, with one extra row if truncated.
 */
function flatten(value, name = "", out = [], depth = 0, limit = MAX_ROWS) {
  if (out.length > limit) return out;
  const nested = isObject(value) || Array.isArray(value);
  if (!nested || depth >= MAX_DEPTH) {
    out.push({ name: name || "value", ...cell(nested ? JSON.stringify(value) : value) });
    return out;
  }
  const entries = Array.isArray(value) ? value.map((item, i) => [`[${i}]`, item]) : Object.entries(value);
  if (!entries.length) { out.push({ name: name || "value", value: Array.isArray(value) ? "Empty list" : "Empty", state: "empty" }); return out; }
  /* A list of plain values reads better on one line than as one row each. */
  if (Array.isArray(value) && value.every((item) => item === null || typeof item !== "object")) {
    out.push({ name: name || "value", ...cell(value.map((item) => (item === null ? "null" : String(item))).join(", ")) });
    return out;
  }
  for (const [key, item] of entries) {
    const safeKey = /[.[\]"]/.test(key) || !key ? "[" + JSON.stringify(key) + "]" : key;
    const next = Array.isArray(value) ? name + key : name && safeKey === key ? name + "." + key : name + safeKey;
    flatten(item, next, out, depth + 1, limit);
    if (out.length > limit) break;
  }
  return out;
}

/** A group of named rows, cut to what one screen can usefully hold. */
const group = (title, value, empty) => {
  const rows = isObject(value) || Array.isArray(value) ? flatten(value) : value === undefined || value === null ? [] : flatten(value);
  const none = rows.length === 1 && rows[0].state === "empty" && rows[0].name === "value";
  return { title, rows: none ? [] : rows.slice(0, MAX_ROWS), cut: rows.length > MAX_ROWS, empty };
};

const fact = (label, value, extra = {}) => ({ label, value: value === null || value === undefined ? "" : typeof value === "object" ? JSON.stringify(value) : String(value), ...extra });
const present = (facts) => facts.filter((f) => f.value !== "");
const pretty = (parsed, text) => (parsed === undefined ? screenText(text) : JSON.stringify(parsed, null, 2));

/**
 * The rows of a before-and-after comparison: every field either copy holds, changed ones first.
 *
 * @param {object} before - The copy kept of the values as they were.
 * @param {object} after - The copy kept of the values as they became.
 * @param {string[]} declared - The columns the writer itself said it changed.
 * @returns {object} Visible rows and a flag for omitted fields.
 */
function comparison(before, after, declared) {
  /* The stored text itself is capped. Compare all of it before choosing visible rows. */
  const fields = value => Object.keys(value).length
    ? new Map(flatten(value, "", [], 0, Number.MAX_SAFE_INTEGER).map(row => [row.name, row]))
    : new Map();
  const was = fields(before);
  const now = fields(after);
  const said = new Set(declared.map((c) => c.toLowerCase()));
  const rows = [...new Set([...was.keys(), ...now.keys()])].map((name) => {
    const a = was.get(name), b = now.get(name);
    return {
      name, before: a ? a.value : "", after: b ? b.value : "",
      before_state: a ? a.state : "absent", after_state: b ? b.state : "absent",
      changed: !a || !b || a.value !== b.value || a.state !== b.state || said.has(name.toLowerCase()),
    };
  });
  return {
    rows: rows.filter(r => r.changed).concat(rows.filter(r => !r.changed)).slice(0, MAX_ROWS),
    cut: rows.length > MAX_ROWS,
  };
}

/**
 * Returns only the bounded display rows for a comparison.
 *
 * @param {object} before - Previously recorded values.
 * @param {object} after - New values.
 * @param {string[]} declared - Fields marked by the writer.
 * @returns {object[]} Changes first, in storage order.
 */
function compare(before, after, declared = []) {
  return comparison(before, after, declared).rows;
}

/**
 * Accepts only primitive numeric fields that were actually present in the stored response.
 *
 * @param {unknown} value - Untrusted status or duration.
 * @returns {number|null} A finite, non-negative number or null.
 */
function numeric(value) {
  if (typeof value !== "number" && !(typeof value === "string" && value.trim())) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * Builds the sections of the entry page from the stored copies.
 *
 * @param {object} stored - The stored text: after (save_new_data), before (save_old_data), request (device_request).
 * @param {string[]} declared - The columns the writer said it changed.
 * @returns {{call: object|null, sections: object[], raw: object[]}} The API call's one-line outcome when the
 *   entry is one, the laid-out sections, and each stored copy as text for the "as stored" view.
 */
function layOut(stored, declared = []) {
  const after = parse(stored.after), before = parse(stored.before), request = parse(stored.request);
  const sections = [];
  let call = null;
  const trail = isObject(after) && Object.hasOwn(after, "response") && (
    isObject(after.request) || (isObject(after.response) && ["status_code", "success"].some(key => Object.hasOwn(after.response, key)))
  );
  if (trail) {
    const sent = isObject(after.request) ? after.request : {};
    const back = isObject(after.response) ? after.response : {};
    const client = isObject(after.client) ? after.client : {};
    const meta = isObject(after.meta) ? after.meta : {};
    const http = numeric(back.status_code ?? back.status);
    const code = Number.isInteger(http) && http >= 100 && http < 600 ? http : null;
    const failed = code >= 400 || [false, "0", 0, "false"].includes(back.success);
    const succeeded = !failed && [true, "1", 1, "true"].includes(back.success);
    const duration = numeric(meta.duration_ms);
    const took = duration === null ? "" : duration.toLocaleString("en-AU") + " ms";
    const statusText = code ? `${code} ${STATUS_WORDS[code] || ""}`.trim() : "";
    // Only the screened response can supply the message. A status or request field cannot explain the outcome.
    const message = typeof back.message === "string" ? back.message.trim() : "";
    call = {
      method: typeof sent.method === "string" ? sent.method.toUpperCase() : "", path: typeof sent.path === "string" ? sent.path : "", status: statusText,
      outcome: succeeded ? "Succeeded" : failed ? "Failed" : "Not recorded", tone: succeeded ? "success" : failed ? "danger" : "neutral", took,
      ...(message && !message.includes(HIDDEN) ? { message } : {}),
    };
    if (isObject(after.request)) sections.push({
      key: "request", title: "What was sent", description: "The request the app or the site made, as it was recorded.",
      facts: present([fact("Method", call.method), fact("Address", call.path, { code: true }), fact("Files attached", sent.has_files === true ? "Yes" : sent.has_files === false ? "No" : "")]),
      groups: [
        group("Fields sent", sent.payload ?? sent.body, sent.payload || sent.body ? "No fields were sent." : "No request fields were recorded."),
        ...(isObject(sent.params) && Object.keys(sent.params).length ? [group("In the address", sent.params, "")] : []),
        ...(isObject(sent.query) && Object.keys(sent.query).length ? [group("After the question mark", sent.query, "")] : []),
      ],
    });
    sections.push({
      key: "response", title: "What came back", description: "The answer the server gave.",
      facts: present([
        fact("Result", call.outcome, { tone: call.tone }), fact("HTTP status", statusText), fact("Message", back.message),
        fact("Answer type", back.type, { code: true }), fact("Time taken", took), fact("Recorded at", meta.logged_at),
      ]),
      groups: [
        ["Errors", back.errors], ["Error", back.error], ["Response data", back.data],
        ["Response body", back.body], ["Response payload", back.payload],
      ].filter(([, value]) => value != null).map(([name, value]) => group(name, value, "No values were recorded.")),
    });
    const place = isObject(client.location)
      ? [client.location.city, client.location.state, client.location.country].filter(v => typeof v === "string" && v).join(", ") || (typeof client.location.note === "string" ? client.location.note : "")
      : "";
    sections.push({
      key: "client", title: "Where it came from", description: "The device and the connection that made the request.",
      facts: present([
        fact("IP address", client.ip, { code: true }), fact("Location", place), fact("Signed in with", client.auth_type),
        fact("Site it came from", client.origin), fact("Page it came from", client.referer), fact("Language", client.accept_language),
        fact("Browser or app", client.user_agent),
      ]),
      groups: isObject(client.device) && Object.keys(client.device).length ? [group("Device", client.device, "")] : [],
    });
  } else if ((isObject(before) && isObject(after)) || (Array.isArray(before) && Array.isArray(after))) {
    const { rows, cut } = comparison(before, after, declared);
    sections.push({
      key: "changes", title: "What changed", description: "Each value as it was and as it became. Changed values come first.",
      facts: [], groups: [], compare: rows, cut, changed_count: rows.filter((r) => r.changed).length,
      empty: "Neither copy holds any values.",
    });
  } else {
    if (after !== undefined) sections.push({ key: "after", title: "What was recorded", description: "The values stored with this entry.", facts: [], groups: [group("Values", after, "Nothing was recorded.")] });
    if (before !== undefined) sections.push({ key: "before", title: "The values before", description: "The copy kept of the values as they were.", facts: [], groups: [group("Values", before, "Nothing was recorded.")] });
  }
  /* The API trail repeats the device's request inside itself; any other entry keeps it only here. */
  if (!trail && request !== undefined) {
    sections.push({ key: "device", title: "Where it came from", description: "What the device sent with the request.", facts: [], groups: [group("Request", request, "Nothing was recorded.")] });
  }
  const raw = [
    { key: "after", title: trail ? "The whole record" : "After", text: pretty(after, stored.after), json: after !== undefined },
    { key: "before", title: "Before", text: pretty(before, stored.before), json: before !== undefined },
    { key: "request", title: "Device request", text: pretty(request, stored.request), json: request !== undefined },
  ].filter((r) => r.text !== "");
  return { call, sections, raw };
}

module.exports = { layOut, flatten, compare, parse, MAX_ROWS };
