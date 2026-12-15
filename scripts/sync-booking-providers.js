const path = require('node:path');

/**
 * Accepts only an explicit apply switch and one bounded batch size.
 *
 * @param {string[]} args - Command-line arguments after the script name.
 * @returns {{dryRun: boolean, limit: number}} Safe defaults for a single invocation.
 */
function parseArgs(args) {
  let apply = false;
  let limit;
  for (const arg of args) {
    if (arg === '--apply' && !apply) apply = true;
    else if (/^--limit=(?:[1-9]\d?|100)$/.test(arg) && limit === undefined) limit = Number(arg.split('=')[1]);
    else throw new Error('Use --apply and --limit=1 through --limit=100 at most once.');
  }
  return { dryRun: !apply, limit: limit ?? 25 };
}

/**
 * Runs one batch and emits only the worker's aggregate progress report.
 *
 * @param {string[]} args - The explicit command-line options.
 * @returns {Promise<void>} Resolves when the connection pool has closed.
 */
async function main(args) {
  const options = parseArgs(args);
  require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });
  const database = require('../src/bootstrap/database');
  try {
    const { runBatch } = require('../src/modules/finance/finance.provider-sync');
    const report = await runBatch(options);
    process.stdout.write(JSON.stringify(report) + '\n');
    if (report.status !== 'ok') process.exitCode = 2;
  } finally {
    await database.close();
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).catch(() => {
    process.stderr.write('Payment sync stopped. Check the database, payment configuration and command options.\n');
    process.exitCode = 1;
  });
}

module.exports = { parseArgs };
