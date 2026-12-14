// Page builder - the two allow-lists the block checker needs, read from the server's settings each
// time (a changed setting needs no code change):
//   BUILDER_MEDIA_ORIGINS  the https origins our pictures and videos are served from, comma separated
//                          (for example https://media.example.com). Empty: only the app's own files.
//   BUILDER_EMBED_HOSTS    the host names an Embed block may load from, comma separated (decision D6).
//                          Empty: no embed is accepted.
// An entry that is not exactly an https origin, or not a plain host name, is left out and said in
// the server log, so a typing mistake can never widen what the builder accepts.
const HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const reported = new Set();

/**
 * Reads a comma-separated setting, keeping only the entries a test accepts.
 *
 * @param {string} name - The setting's name.
 * @param {(entry: string) => boolean} accepts - Whether an entry is well formed.
 * @returns {string[]} The accepted entries, in order, without doubles.
 */
function listOf(name, accepts) {
  const kept = [];
  for (const entry of String(process.env[name] || "").split(",").map((part) => part.trim()).filter(Boolean)) {
    if (accepts(entry)) {
      if (!kept.includes(entry)) kept.push(entry);
    } else if (!reported.has(`${name}=${entry}`)) {
      // Said once per value, not on every save.
      reported.add(`${name}=${entry}`);
      console.error(`[builder] ${name}: an entry was left out because it is not ${name === "BUILDER_MEDIA_ORIGINS" ? "an https origin" : "a host name"}.`);
    }
  }
  return kept;
}

/**
 * Whether a text is exactly an https origin: no path, no sign-in part, nothing else.
 *
 * @param {string} entry - The text.
 * @returns {boolean} True for "https://host" or "https://host:port".
 */
function isHttpsOrigin(entry) {
  try {
    const url = new URL(entry);
    return url.protocol === "https:" && url.origin === entry && !url.username && !url.password;
  } catch {
    return false;
  }
}

/**
 * The options checkBlocks() is called with.
 *
 * @returns {{mediaOrigins: string[], embedHosts: string[]}} The two allow-lists.
 */
const checkOptions = () => {
  const mediaOrigins = listOf("BUILDER_MEDIA_ORIGINS", isHttpsOrigin);
  if (!String(process.env.BUILDER_MEDIA_ORIGINS || "").trim() && process.env.AWS_S3_BUCKET && process.env.AWS_REGION) {
    try {
      const origin = new URL(require("../../services/s3.service").publicUrl("page-builder/check")).origin;
      if (isHttpsOrigin(origin)) mediaOrigins.push(origin);
    } catch { /* An incomplete storage configuration offers no origin. */ }
  }
  return { mediaOrigins, embedHosts: listOf("BUILDER_EMBED_HOSTS", (entry) => HOST.test(entry)) };
};

module.exports = { checkOptions };
