const { createHash } = require("node:crypto");
const processRunner = require("node:child_process");
const path = require("node:path");
const { SNIFF_NODE_DIR } = require("../../scripts/sibling-repos");
const guard = require("./send-guard.service");

/**
 * Hands a committed profile to the visitor service under its own configuration.
 * The private pipe keeps contact data out of process arguments and log entries.
 *
 * @param {number} id - Newly committed customer.
 * @param {number} creator - Signed-in staff member.
 * @param {object} input - Validated details confirmed by the identity service.
 * @returns {void} Delivery continues independently of the account transaction.
 */
function start(id, creator, input) {
  if (guard.isBlocked() || process.env.NODE_TEST_CONTEXT || process.env.OFFLINE_QC === "1") return;
  const env = { SKIP_DB_SYNC: "true" };
  for (const key of ["PATH", "SystemRoot", "TEMP", "TMP", "TZ", "HOME", "USERPROFILE"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const worker = processRunner.execFile(process.execPath, [path.join(SNIFF_NODE_DIR, "scripts", "admin-customer-welcome.js")], {
    cwd: SNIFF_NODE_DIR, env, windowsHide: true, timeout: 90000, maxBuffer: 65536,
  }, error => {
    if (error) console.warn("[customer] Check welcome delivery for account %d.", id);
  });
  worker.stdin.on("error", () => { /* The completion handler reports worker failures without personal data. */ });
  worker.stdin.end(JSON.stringify({
    id, creator, phone: input.mobile, lastName: input.lastname,
    fingerprint: createHash("sha256").update(input.email.trim().toLowerCase()).digest("hex"),
  }));
}

module.exports = { start };
