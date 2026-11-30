// The SniffSpace sign-in page (sniff-new-authentication) - the old admin's own sign-in, which the
// new admin now uses the same way (owner, 2026-11-26). The admin is sent to
//   ADMIN_AUTH_URL?app=new-admin
// signs in there (password, and the emailed code when 2FA is on), and is sent back to the new
// admin's /auth/callback with chkkey + token - what myAdmin's validate_2fector_admin receives
// (LoginController::afterlogin). chkkey is the dtm_user_auth.2fa_key that page wrote, encrypted by
// its CryptoHelper: AES-256-CBC, the key AUTH_APP_CRYPTO_KEY, the IV its first 16 characters,
// base64 twice. token is the encryption service's token (checkUserAuthApi checks it).
//
// Settings (from .env only):
//   ADMIN_AUTH_URL        the sign-in page's admin address, e.g. https://login.example/admin
//   AUTH_APP_CRYPTO_KEY   the sign-in page's CryptoHelper key (app/Helpers/CryptoHelper.php)
// Without both, the admin keeps its own sign-in form (the switch and the way back).
const crypto = require("node:crypto");

const APP_FLAG = "new-admin";

const url = () => {
  const value = String(process.env.ADMIN_AUTH_URL || "").trim();
  return /^https?:\/\/[^\s'"<>\\`]+$/i.test(value) ? value : "";
};
const key = () => String(process.env.AUTH_APP_CRYPTO_KEY || "");

const enabled = () => url() !== "" && key().length > 0;

/** Where to send the admin to sign in; "" when the sign-in page is not set up. */
const signInUrl = () => {
  const base = url();
  if (!base || !key()) return "";
  return `${base}${base.includes("?") ? "&" : "?"}app=${APP_FLAG}`;
};

/* PHP's openssl_* pads a short key or IV with NUL bytes and cuts a long one. */
const fit = (text, size) => {
  const out = Buffer.alloc(size);
  Buffer.from(String(text), "utf8").copy(out, 0, 0, size);
  return out;
};

/** CryptoHelper::encrypt - used by the tests to make a link the way the sign-in page does. */
const encrypt = (text) => {
  const cipher = crypto.createCipheriv("aes-256-cbc", fit(key(), 32), fit(key(), 16));
  const inner = Buffer.concat([cipher.update(String(text), "utf8"), cipher.final()]).toString("base64");
  return Buffer.from(inner, "utf8").toString("base64");
};

/** CryptoHelper::decrypt - the plain text, or null when the value is not one the sign-in page made. */
const decrypt = (value) => {
  if (typeof value !== "string" || value === "" || !key()) return null;
  try {
    /* A '+' that a query string turned into a space is put back; base64 never holds spaces. */
    const inner = Buffer.from(value.replace(/ /g, "+"), "base64").toString("utf8");
    const decipher = crypto.createDecipheriv("aes-256-cbc", fit(key(), 32), fit(key(), 16));
    return Buffer.concat([decipher.update(Buffer.from(inner, "base64")), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
};

module.exports = { APP_FLAG, enabled, signInUrl, encrypt, decrypt };
