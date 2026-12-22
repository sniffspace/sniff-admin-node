// Process entry: load .env from this code's own folder, refuse a bad NODE_ENV
// or a missing key before anything else loads, connect, listen, and stop
// cleanly on SIGTERM/SIGINT so a deploy never cuts a request in half.
require("dotenv").config({ path: require("./config/paths").ENV_FILE });

const { assertNodeEnv, assertRequiredKeys, positiveInt, adminPort, listenProblem } = require("./config/env");

async function start() {
  const nodeEnv = assertNodeEnv();
  assertRequiredKeys();

  const http = require("node:http");
  const app = require("./bootstrap/app");
  const database = require("./bootstrap/database");

  await database.connectDB();

  const port = adminPort();
  const server = http.createServer(app);
  // Slow-client bounds, like sniff-node: a stalled upload cannot hold a worker forever.
  server.requestTimeout = positiveInt(process.env.SERVER_REQUEST_TIMEOUT_MS, 60 * 1000);
  server.headersTimeout = positiveInt(process.env.SERVER_HEADERS_TIMEOUT_MS, 65 * 1000);
  server.keepAliveTimeout = positiveInt(process.env.SERVER_KEEPALIVE_TIMEOUT_MS, 5 * 1000);

  /* A listen failure is a start-up problem, not a crash: say which port and what to do about it,
     instead of letting the "error" event reach the uncaught handler as a Node stack. */
  server.on("error", (error) => {
    console.error(listenProblem(error, port));
    process.exit(1);
  });

  server.listen(port, () => {
    console.log(`[admin-api] ${nodeEnv} listening on port ${port}`);
    // Customer search reads a decrypted index of the sign-in store; build it now
    // (about a second) so the first search does not wait. Never blocks the start.
    require("./services/identity.service").identity.warmSearch();
    // The Activity logs list numbers its pages from a count kept in memory; build it now, in small
    // bounded reads, so the first person to open the log sees the total at once.
    require("./modules/logs/logs.tally").warm();
  });

  let stopping = false;
  const shutdown = (signal) => {
    if (stopping) return;
    stopping = true;
    console.log(`[admin-api] ${signal} received - closing`);
    server.close(() => {
      database.close().catch(() => {}).finally(() => process.exit(0));
    });
    setTimeout(() => process.exit(1), 10 * 1000).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

process.on("unhandledRejection", (error) => {
  console.error("[admin-api] unhandled rejection:", error && error.message ? error.message : error);
});
process.on("uncaughtException", (error) => {
  console.error("[admin-api] uncaught exception:", error && error.stack ? error.stack : error);
  process.exit(1);
});

start().catch((error) => {
  console.error(`[admin-api] failed to start: ${error && error.message ? error.message : error}`);
  process.exit(1);
});
