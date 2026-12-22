// A customer's sessions (where they are signed in to the app) and bank details.
//
// Sessions are the app's own: one dtm_login_tokens row per signed-in device,
// its expires_at pushed forward on every request (so "active" = not expired),
// with the device's name from dtm_devices. Signing someone out deletes the row,
// exactly what the app's Security Settings does; the app's live-session socket
// re-checks every minute, so an open app notices within about a minute.
//
// Bank details: the main table holds masked copies; the real BSB, account
// number, name and bank come from the Laravel store, decrypted (never masked).
// Every look at them is recorded in dtm_log.
const { queries } = require("./customers.queries");
const { identity } = require("../../services/identity.service");
const log = require("../../helpers/log.helper");
const { wallClock } = require("../../helpers/clock.helper");

const ok = (message, type, data) => ({ status: "1", code: 200, type, message, data });
const fail = (code, type, message, data = null) => ({ status: "0", code, type, message, data });

/* UTC column -> Sydney wall clock as ISO, the form every screen time takes. */
const sydney = (value) => {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(`${String(value).replace(" ", "T")}Z`);
  return Number.isNaN(d.getTime()) ? null : `${wallClock(d).replace(" ", "T")}.000Z`;
};
const asDate = (value) => (value instanceof Date ? value : value ? new Date(`${String(value).replace(" ", "T")}Z`) : null);

const customerOr404 = async (id) => {
  const u = await queries.one(id);
  return u && u.access_level === "front" ? u : null;
};

/**
 * Reads what the app recorded about a device (its browser and system). The column is JSON, and text on some servers.
 *
 * @param {object|string|null} value - The stored details.
 * @returns {object} The details, or an empty object when there are none or they cannot be read.
 */
const metaOf = (value) => {
  if (!value) return {};
  if (typeof value === "object") return Array.isArray(value) ? {} : value;
  try {
    const parsed = JSON.parse(String(value));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
};

/* The device sent these words itself, so they are cut and stripped of markup before they are shown. */
const shortText = (value) => String(value ?? "").replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, 40);

/* Android and iPhone come first: their user agents also name Linux and Mac. "Darwin" must not read as Windows. */
const SYSTEMS = [[/android/i, "Android"], [/iphone/i, "iPhone"], [/ipad/i, "iPad"], [/\bwin(32|64|dows)?\b/i, "Windows"], [/mac/i, "macOS"], [/cros/i, "ChromeOS"], [/linux/i, "Linux"]];

/**
 * Names the system a browser runs on, from the browser's own platform word or its user agent.
 *
 * @param {object} meta - What the app recorded about the device.
 * @returns {string} "Windows", "macOS", "Android" and so on; empty when it cannot be told.
 */
const systemOf = (meta) => {
  for (const source of [meta.browser_platform, meta.browser_user_agent]) {
    const found = source && SYSTEMS.find(([pattern]) => pattern.test(String(source)));
    if (found) return found[1];
  }
  return "";
};

/**
 * Says whether a session is on the website or in the phone app, by the app's own rule (its Security Settings).
 *
 * @param {object} s - The session row with its device columns.
 * @returns {"web"|"app"} Where the person is signed in.
 */
const kindOf = (s) => (metaOf(s.device_meta).browser_name || /web|browser/i.test(`${s.device_name || ""} ${s.platform || ""} ${s.model_name || ""}`) ? "web" : "app");

/**
 * Names a session's device: the person's own name for it, then "Chrome 142 on Windows" for a website session
 * whose browser the app recorded (owner, 22 Dec 2026: two sessions both called "Web Browser" could not be told
 * apart), then the device or model with its platform.
 *
 * @param {object} s - The session row with its device columns.
 * @returns {string} The name shown on the screen and in the log.
 */
const deviceLabel = (s) => {
  if (s.nickname) return s.nickname;
  const meta = metaOf(s.device_meta);
  const browser = shortText(meta.browser_name);
  if (browser) {
    const version = /^\d{1,4}/.exec(String(meta.browser_version ?? ""));
    const system = systemOf(meta);
    return `${browser}${version ? ` ${version[0]}` : ""}${system ? ` on ${system}` : ""}`;
  }
  const name = s.device_name || s.model_name || "";
  const platform = s.platform || s.device_type || "";
  if (name && platform && !name.toLowerCase().includes(platform.toLowerCase())) return `${name} (${platform})`;
  return name || platform || "Unknown device";
};

const sessions = async (id) => {
  if (!(await customerOr404(id))) return fail(404, "not_found", "That customer does not exist.");
  const now = Date.now();
  const rows = (await queries.sessions(id)).map((s) => {
    const expires = asDate(s.expires_at);
    return {
      id: Number(s.id),
      device: deviceLabel(s),
      kind: kindOf(s),
      device_ref: s.device_uid ? `…${String(s.device_uid).slice(-6)}` : "",
      active: Boolean(expires && expires.getTime() > now),
      last_active_at: sydney(s.last_active_at),
      first_seen: sydney(s.first_seen),
      expires_at: sydney(s.expires_at),
    };
  });
  return ok("Sessions", "customer_sessions", { rows, active: rows.filter((r) => r.active).length });
};

/** sessionId null = every device. */
const signOut = async (id, sessionId, actor) => {
  const u = await customerOr404(id);
  if (!u) return fail(404, "not_found", "That customer does not exist.");
  const ended = await queries.signOut(id, sessionId || null);
  if (sessionId && !ended) return fail(404, "not_found", "That session has already ended.");
  await log.writeActivity({
    user: actor.user,
    logType: "Customer signed out",
    description: sessionId
      ? `Customer ${id}${u.firstname ? ` (${u.firstname})` : ""} signed out of one device (session ${sessionId})`
      : `Customer ${id}${u.firstname ? ` (${u.firstname})` : ""} signed out of every device (${ended} session${ended === 1 ? "" : "s"})`,
    newData: { session: sessionId || "all", ended },
  });
  return ok(
    sessionId ? "Signed out of that device." : ended ? `Signed out of ${ended} device${ended === 1 ? "" : "s"}.` : "They were not signed in anywhere.",
    "customer_signed_out",
    { ended },
  );
};

/* Payout accounts belong to hosts: only "Host" or "Both" accounts have this (owner rule 2026-10-24). */
const HOST_TYPES = Object.freeze(["space", "both"]);

/** The masked account number the app itself stores, e.g. "******1234". */
const maskedAccountNumber = (displayData) => {
  try {
    const parsed = typeof displayData === "string" ? JSON.parse(displayData) : displayData;
    return parsed && parsed.account_number ? String(parsed.account_number).trim() : "";
  } catch {
    return "";
  }
};

/**
 * CHANGE-2820 - real bank details only after an access code (the old admin asked
 * for its own code here too). Without one the screen shows the masked account
 * number the app stores, and the sign-in service is not asked at all.
 */
const bank = async (id, actor, revealed = true) => {
  const u = await customerOr404(id);
  if (!u) return fail(404, "not_found", "That customer does not exist.");
  if (!HOST_TYPES.includes(u.account_type)) {
    return fail(409, "not_host", "Bank details are for hosts. This customer uses SniffSpace as a dog owner only.");
  }
  const [accounts, walletCents] = await Promise.all([queries.bankAccounts(id), queries.walletBalanceCents(id)]);
  let notice = null;
  let real = new Map();
  if (accounts.length && revealed) {
    /* One encryption-service read per account, by our own account row id (Laravel's bankid). */
    const found = await identity.bankDetails(id, accounts.map((a) => a.id));
    if (found.ok) real = found.byBankId;
    else notice = found.reason === "not_configured"
      ? "Bank details come from the sign-in service, which is not set up on this server (LARAVEL_BASE_URL)."
      : found.reason === "locked" || found.reason === "access_ended"
        ? "Enter your access code again to see bank details."
        : "Bank details could not be loaded from the sign-in service right now. Try again shortly.";
  }
  const rows = accounts.map((a) => {
    const d = revealed ? real.get(Number(a.id)) : null;
    const state = !revealed ? "masked" : notice ? "unavailable" : !d ? "missing" : d.unreadable ? "unreadable" : "ok";
    return {
      id: Number(a.id),
      is_default: String(a.is_default) === "1",
      method: a.method_code === "bank" ? "Bank account" : a.method_code || "Bank account",
      identity: state,
      account_holder_name: state === "ok" ? d.account_holder_name || "" : null,
      bank_name: state === "ok" ? d.bank_name || "" : null,
      bsb_code: state === "ok" ? d.bsb_code || "" : null,
      account_number: state === "ok" ? d.account_number || "" : state === "masked" ? maskedAccountNumber(a.display_data) : null,
      added: sydney(a.created_date), // TIMESTAMP: stored UTC
    };
  });
  if (rows.some((r) => r.identity === "ok")) {
    await log.writeActivity({
      user: actor.user,
      logType: "Customer bank details viewed",
      description: `Bank details of customer ${id}${u.firstname ? ` (${u.firstname})` : ""} viewed (${rows.length} account${rows.length === 1 ? "" : "s"})`,
      newData: { accounts: rows.map((r) => r.id) },
    });
  }
  return ok("Bank details", "customer_bank", { rows, wallet_cents: walletCents, identity_revealed: revealed, notice });
};

module.exports = { sessions, signOut, bank, deviceLabel, maskedAccountNumber, HOST_TYPES };
