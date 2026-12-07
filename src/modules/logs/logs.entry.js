// Lays one log entry out for a person investigating it: what was sent, what came back, where it
// came from and what changed - as labelled rows, built here so the screen only renders them.
//
// The stored copies are JSON written by three different writers (the app's API trail, the app's
// own events and the old site), so each is read for what it is and never assumed: text that does
// not parse is shown exactly as stored.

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
  try { return JSON.parse(trimmed); } catch { return undefined; }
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
 * @returns {object[]} Rows of {name, value, state}; never more than MAX_ROWS + 1, so the caller can tell there were more.
 */
function flatten(value, name = "", out = [], depth = 0) {
  if (out.length > MAX_ROWS) return out;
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
    const next = Array.isArray(value) ? `${name}${key}` : name ? `${name}.${key}` : key;
    flatten(item, next, out, depth + 1);
    if (out.length > MAX_ROWS) break;
  }
  return out;
}

/** A group of named rows, cut to what one screen can usefully hold. */
const group = (title, value, empty) => {
  const rows = isObject(value) || Array.isArray(value) ? flatten(value) : value === undefined || value === null ? [] : flatten(value);
  const none = rows.length === 1 && rows[0].state === "empty" && rows[0].name === "value";
  return { title, rows: none ? [] : rows.slice(0, MAX_ROWS), cut: rows.length > MAX_ROWS, empty };
};

const fact = (label, value, extra = {}) => ({ label, value: value === null || value === undefined ? "" : String(value), ...extra });
const present = (facts) => facts.filter((f) => f.value !== "");
const pretty = (parsed, text) => (parsed === undefined ? String(text || "") : JSON.stringify(parsed, null, 2));

/**
 * The rows of a before-and-after comparison: every field either copy holds, changed ones first.
 *
 * @param {object} before - The copy kept of the values as they were.
 * @param {object} after - The copy kept of the values as they became.
 * @param {string[]} declared - The columns the writer itself said it changed.
 * @returns {object[]} Rows of {name, before, after, changed, before_state, after_state}.
 */
function compare(before, after, declared) {
  const was = new Map(flatten(before).map((r) => [r.name, r]));
  const now = new Map(flatten(after).map((r) => [r.name, r]));
  const said = new Set(declared.map((c) => c.toLowerCase()));
  const rows = [...new Set([...was.keys(), ...now.keys()])].slice(0, MAX_ROWS).map((name) => {
    const a = was.get(name), b = now.get(name);
    return {
      name, before: a ? a.value : "", after: b ? b.value : "",
      before_state: a ? a.state : "absent", after_state: b ? b.state : "absent",
      changed: !a || !b || a.value !== b.value || a.state !== b.state || said.has(name.toLowerCase()),
    };
  });
  return rows.filter((r) => r.changed).concat(rows.filter((r) => !r.changed));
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
  const trail = isObject(after) && isObject(after.request) && isObject(after.response);
  if (trail) {
    const { request: sent, response: back, client = {}, meta = {} } = after;
    const code = Number(back.status_code) || null;
    const succeeded = String(back.success) === "1" || back.success === true;
    const took = Number.isFinite(Number(meta.duration_ms)) && meta.duration_ms !== null && meta.duration_ms !== "" ? `${Number(meta.duration_ms).toLocaleString("en-AU")} ms` : "";
    const statusText = code ? `${code} ${STATUS_WORDS[code] || ""}`.trim() : "";
    call = {
      method: String(sent.method || "").toUpperCase(), path: String(sent.path || ""), status: statusText,
      outcome: succeeded ? "Succeeded" : "Failed", tone: succeeded ? "success" : "danger", took,
    };
    sections.push({
      key: "request", title: "What was sent", description: "The request the app or the site made, as it was recorded.",
      facts: present([fact("Method", call.method), fact("Address", call.path, { code: true }), fact("Files attached", sent.has_files === true ? "Yes" : sent.has_files === false ? "No" : "")]),
      groups: [
        group("Fields sent", sent.payload, "No fields were sent."),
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
      groups: [],
    });
    const place = isObject(client.location)
      ? [client.location.city, client.location.state, client.location.country].filter(Boolean).join(", ") || String(client.location.note || "")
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
  } else if (isObject(before) && isObject(after)) {
    const rows = compare(before, after, declared);
    sections.push({
      key: "changes", title: "What changed", description: "Each value as it was and as it became. Changed values come first.",
      facts: [], groups: [], compare: rows, changed_count: rows.filter((r) => r.changed).length,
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
