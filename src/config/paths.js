// Every path the service needs, resolved from THIS file's location — never from
// the folder the process happened to be started in. A server launched from
// another directory (pm2, a cron, a shell elsewhere) still finds its own .env.
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..", "..");

module.exports = {
  ROOT,
  ENV_FILE: path.join(ROOT, ".env"),
  LOGS_DIR: path.join(ROOT, "logs"),
  UPLOADS_DIR: path.join(ROOT, "uploads"),
};
