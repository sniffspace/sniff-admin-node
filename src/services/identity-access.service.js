// Who may currently see a customer's REAL email, mobile, surname and bank details: myAdmin's
// access code, kept where myAdmin keeps it - in the encryption service (Laravel's
// dtm_otp_verified, owner 2026-11-26: customer data "jesa old me"). After the right code
// Laravel hands back a token (already encrypted: Node needs no key) that stays valid 30
// minutes after its LAST successful read - Laravel moves that window itself on every
// getUserData (UserController::checkUserProficeAaccess). Node keeps the token per SIGNED-IN
// SESSION:
//   - a second browser or a new sign-in asks for its own code; signing out ends it;
//   - in this process only - no table is added (owner rule); a restart asks for a code again;
//   - Node's own window is one minute SHORTER than Laravel's and moves only when a Laravel
//     read with the token succeeds, the moment Laravel moves its own (an edit does not move
//     Laravel's window, so it does not move this one). A token Node still trusts is
//     therefore always one Laravel still accepts - and asking Laravel with a token it no
//     longer accepts would make it email the admin a fresh code.
//
// Nothing here decides WHO may ask for the code: that is each route's own permission.

/** Laravel: Carbon::now()->addMinutes(30) on every verified read. */
const LARAVEL_WINDOW_SECONDS = 30 * 60;
const SAFETY_SECONDS = 60;
const WINDOW_MS = (LARAVEL_WINDOW_SECONDS - SAFETY_SECONDS) * 1000;

/** sessionAuthId -> { adminId, token, until (epoch ms) } */
const granted = new Map();

const keyOf = (authId) => {
  const id = Number(authId);
  return Number.isInteger(id) && id > 0 ? id : null;
};

const entryOf = (authId) => {
  const key = keyOf(authId);
  if (!key) return null;
  const now = Date.now();
  for (const [k, e] of granted) if (e.until <= now) granted.delete(k);
  return granted.get(key) || null;
};

/**
 * Where this session stands. Looking does NOT move the window - only a Laravel read does.
 * @returns {{revealed: boolean, expires_in_seconds: number}}
 */
const state = (authId) => {
  const e = entryOf(authId);
  if (!e) return { revealed: false, expires_in_seconds: 0 };
  return { revealed: true, expires_in_seconds: Math.max(0, Math.round((e.until - Date.now()) / 1000)) };
};

/** True while this session may see real values. */
const isRevealed = (authId) => state(authId).revealed;

/** After the right code: Laravel's token for this session. */
const grant = (authId, { adminId, token } = {}) => {
  const key = keyOf(authId);
  const admin = Number(adminId);
  const value = String(token || "");
  if (!key || !Number.isInteger(admin) || admin <= 0 || !value) return { revealed: false, expires_in_seconds: 0 };
  granted.set(key, { adminId: admin, token: value, until: Date.now() + WINDOW_MS });
  return state(key);
};

/** What a Laravel read is sent with, while Node still trusts the token; otherwise null. */
const credentials = (authId) => {
  const e = entryOf(authId);
  return e ? { adminId: e.adminId, token: e.token } : null;
};

/** Laravel accepted this token just now and moved its own window: move this one too. */
const touch = (authId, token) => {
  const e = entryOf(authId);
  if (e && e.token === String(token)) e.until = Date.now() + WINDOW_MS;
};

/** Sign-out, "Hide again", and a token Laravel no longer accepts. */
const revoke = (authId) => {
  const key = keyOf(authId);
  if (key) granted.delete(key);
};

/** The window shown to the admin: 29 minutes. */
const revealMinutes = () => Math.floor(WINDOW_MS / 60000);

/** Tests only. */
const _reset = () => granted.clear();

module.exports = { state, isRevealed, grant, credentials, touch, revoke, revealMinutes, WINDOW_MS, _reset };
