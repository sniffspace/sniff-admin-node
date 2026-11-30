// Where the customer app's API (sniff-node) and the old PHP site sit on this machine.
// scripts/copy-app-cancel-rules.js and the "copied code is the app's" tests read
// their files (read-only). Default: next to this repository, as in the
// sniffspace-stage folder. When node-admin lives somewhere else, point at them:
//   SNIFF_NODE_DIR=D:/wamp64/www/2026/sniffspace-stage/sniff-node
//   OLD_SITE_DIR=D:/wamp64/www/2026/sniffspace-stage/sniff-livewebsite-stage
const path = require("path");

const dirFromEnv = (name, fallback) => {
  const value = String(process.env[name] || "").trim();
  return value ? path.resolve(value) : fallback;
};

const SNIFF_NODE_DIR = dirFromEnv("SNIFF_NODE_DIR", path.join(__dirname, "../../sniff-node"));
const OLD_SITE_DIR = dirFromEnv("OLD_SITE_DIR", path.join(__dirname, "../../sniff-livewebsite-stage"));
const NOT_FOUND = "sniff-node was not found next to this repository - set SNIFF_NODE_DIR to run this check";

module.exports = { SNIFF_NODE_DIR, SNIFF_NODE_SRC: path.join(SNIFF_NODE_DIR, "src"), OLD_SITE_DIR, NOT_FOUND };
