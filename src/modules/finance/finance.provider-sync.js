const { sequelize } = require('../../bootstrap/database');
const WORKER_CODES = Object.freeze(['not_external', 'awaiting_payment', 'invalid_payment', 'invalid_settlement',
  'shared_capture', 'amount_mismatch', 'provider_timeout', 'provider_error', 'retry_exhausted', 'response_too_large']);
const LOCK = "CONCAT('ss.settlements.', LEFT(SHA2(DATABASE(), 256), 40))";
const READY = "(ss_sync_status = 'pending' AND ss_next_sync_at IS NULL) OR (ss_sync_status = 'retry' AND ss_next_sync_at <= UTC_TIMESTAMP())";
// A recorded settlement can stop matching after a legacy booking change.
const SYNCED_SQL = `(b.ss_sync_status = 'synced'
  AND b.ss_provider = CASE WHEN b.payment_method = '1' THEN 'stripe' WHEN b.payment_method = '0' THEN 'paypal' END
  AND b.ss_paid_cents IS NOT NULL AND b.ss_fee_cents IS NOT NULL AND b.ss_net_cents IS NOT NULL
  AND b.ss_paid_cents > 0 AND b.ss_paid_cents = ROUND(b.paid_from_other * 100)
  AND b.ss_fee_cents >= 0 AND b.ss_net_cents >= 0 AND b.ss_paid_cents = CAST(b.ss_fee_cents AS DECIMAL(20,0)) + b.ss_net_cents)`;
const SOURCE_HASH = `SHA2(JSON_ARRAY(b.booking_status, b.is_deleted, b.payment_status, b.payment_method,
  b.paid_from_other, b.paid_from_wallet, b.total_price, b.discountamout, b.transcation_id,
  SHA2(b.payment_intent, 256), SHA2(b.payment_response, 256)), 256)`;
const MAX_ATTEMPTS = 8;
const BATCH_MS = 25000;
const SQL_MS = 2000;
let settlementRevision = 0;

/**
 * Changes the finance dashboard's cache key after local settlement writes.
 *
 * @returns {number} The current in-process settlement revision.
 */
function revision() {
  return settlementRevision;
}

/**
 * Enables settlement reads only after all fields and both complete indexes exist.
 *
 * @returns {Promise<boolean>} Whether this database can safely run the settlement queue.
 */
async function availability() {
  try {
    const [[schema]] = await sequelize.query(`SELECT /*+ MAX_EXECUTION_TIME(1000) */
      (SELECT COUNT(*) FROM information_schema.columns
       WHERE table_schema = DATABASE() AND table_name = 'dtm_booking'
         AND column_name IN ('ss_provider','ss_paid_cents','ss_fee_cents','ss_net_cents','ss_sync_status',
                             'ss_sync_at','ss_next_sync_at','ss_sync_attempts','ss_response','ss_payment_ref')) AS fields,
      GROUP_CONCAT(CASE WHEN index_name = 'idx_ss_sync_queue' THEN column_name END ORDER BY seq_in_index) AS queue_columns,
      GROUP_CONCAT(CASE WHEN index_name = 'uq_ss_provider_ref' AND non_unique = 0 THEN column_name END ORDER BY seq_in_index) AS unique_columns
      FROM information_schema.statistics
      WHERE table_schema = DATABASE() AND table_name = 'dtm_booking' AND sub_part IS NULL
        AND index_name IN ('idx_ss_sync_queue','uq_ss_provider_ref')`);
    return Number(schema?.fields) === 10 && schema.queue_columns === 'ss_sync_status,ss_next_sync_at,id'
      && schema.unique_columns === 'ss_provider,ss_payment_ref';
  } catch {
    return false;
  }
}

/**
 * Keeps the advisory lock on one physical connection, with autocommit between provider reads.
 *
 * @param {Function} work - A callback receiving a parameterised SQL executor.
 * @returns {Promise<void>} Resolves after the session is released or discarded.
 */
async function session(work) {
  const pool = sequelize.connectionManager;
  const connection = await pool.getConnection({ type: 'WRITE', useMaster: true });
  let discard = false;
  try {
    const client = connection.promise();
    await work(async (sql, values = []) => {
      const [rows] = await client.execute({ sql, values, timeout: SQL_MS });
      return rows;
    });
  } catch (error) {
    // A timeout or uncertain unlock must not return a lock-bearing connection to the pool.
    discard = true;
    throw error;
  } finally {
    if (discard) await pool.destroyConnection(connection);
    else pool.releaseConnection(connection);
  }
}

/**
 * Takes bounded index ranges from both ends of the backlog and the earliest due retries.
 *
 * @param {Function} query - The single-session SQL executor.
 * @param {number} limit - Maximum visits to consider.
 * @param {number} now - Current UTC time in milliseconds.
 * @returns {Promise<number[]>} Unique IDs with at most one extra page of lookahead.
 */
async function queuedIds(query, limit, now) {
  const base = 'SELECT /*+ MAX_EXECUTION_TIME(1500) */ id FROM dtm_booking FORCE INDEX (idx_ss_sync_queue) WHERE ';
  const pending = base + "ss_sync_status = 'pending' AND ss_next_sync_at IS NULL AND id > 0 ORDER BY id ";
  const groups = [
    await query(pending + 'DESC LIMIT ?', [limit + 1]),
    await query(pending + 'ASC LIMIT ?', [limit + 1]),
    await query(base + "ss_sync_status = 'retry' AND ss_next_sync_at <= UTC_TIMESTAMP() ORDER BY ss_next_sync_at, id LIMIT ?", [limit + 1]),
  ];
  const start = limit < groups.length ? Math.floor(now / 60000) % groups.length : 0;
  const ids = new Set();
  for (let i = 0; i <= limit && ids.size <= limit; i++) {
    for (let j = 0; j < groups.length; j++) {
      const row = groups[(start + j) % groups.length][i];
      if (row) ids.add(Number(row.id));
    }
  }
  return [...ids];
}

/**
 * Fetches the payment evidence only for the selected primary keys.
 *
 * @param {Function} query - The single-session SQL executor.
 * @param {number[]} ids - The selected IDs in fair processing order.
 * @returns {Promise<object[]>} Matching bookings, including a fingerprint of the payment inputs.
 */
async function selectedRows(query, ids) {
  const rows = await query(`SELECT /*+ MAX_EXECUTION_TIME(1500) */ b.id, b.booking_status, b.is_deleted,
      b.payment_status, b.payment_method, b.paid_from_other, b.transcation_id,
      LEFT(b.payment_intent, 121) AS payment_intent,
      CASE WHEN OCTET_LENGTH(b.payment_response) <= 65536 THEN b.payment_response END AS payment_response,
      OCTET_LENGTH(b.payment_response) > 65536 AS oversized, b.ss_sync_status, b.ss_sync_attempts,
      ${SOURCE_HASH} AS source_hash
    FROM dtm_booking b WHERE b.id IN (${ids.map(() => '?').join(',')}) AND (${READY})`, ids);
  const byId = new Map(rows.map(row => [Number(row.id), row]));
  return ids.map(id => byId.get(id)).filter(Boolean);
}

/**
 * Checks the external share as a decimal amount with at most two fractional digits.
 *
 * @param {string|number|null} amount - The stored paid_from_other amount.
 * @returns {number|null} The integer cents, or null when the amount is absent or invalid.
 */
function externalCents(amount) {
  const match = /^(\d{1,8})(?:\.(\d{1,2}))?$/.exec(String(amount ?? ''));
  return match ? Number(match[1]) * 100 + Number((match[2] || '').padEnd(2, '0')) : null;
}

/**
 * Reads a single settlement and rejects any incomplete or unallocatable provider evidence.
 *
 * @param {object} row - A candidate booking with the minimum required payment fields.
 * @param {Function} read - A read-only provider client.
 * @param {number} timeout - Milliseconds left for the request.
 * @returns {Promise<object>} A classified result without speculative fee allocations.
 */
async function inspect(row, read, timeout) {
  const provider = { 0: 'paypal', 1: 'stripe' }[String(row.payment_method)];
  const amount = externalCents(row.paid_from_other);
  if (!provider || !['1', '3', '4'].includes(String(row.booking_status)) || ['2', '3'].includes(String(row.payment_status))) {
    return { status: 'review', code: 'invalid_payment' };
  }
  // A confirmed visit can still carry the legacy default payment_status of zero.
  if (!amount) return { status: String(row.payment_status) === '0' ? 'retry' : 'review', code: 'awaiting_payment' };
  if (Number(row.oversized)) return { status: 'review', code: 'response_too_large' };
  const controller = new AbortController();
  let timer;
  try {
    const expired = new Promise(resolve => {
      timer = setTimeout(() => {
        controller.abort();
        resolve({ status: 'retry', code: 'provider_timeout' });
      }, timeout);
    });
    const result = await Promise.race([read(row, { signal: controller.signal }), expired]);
    if (result?.status === 'retry' || result?.status === 'review') return result;
    const reference = provider === 'stripe' ? /^ch_[a-zA-Z0-9]{1,110}$/ : /^[A-Z0-9]{17}$/;
    if (result?.status !== 'synced' || result.provider !== provider ||
        typeof result.reference !== 'string' || !reference.test(result.reference) ||
        ![result.paid_cents, result.fee_cents, result.net_cents].every(Number.isSafeInteger) ||
        result.fee_cents < 0 || result.net_cents < 0 || result.paid_cents - result.fee_cents !== result.net_cents) {
      return { status: 'review', code: 'invalid_settlement' };
    }
    if (result.paid_cents !== amount) return { status: 'review', code: 'amount_mismatch' };
    return result;
  } catch {
    return { status: 'retry', code: 'provider_error' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Keeps only known response fields. Raw provider messages, payment payloads and actor details stay out.
 *
 * @param {object} result - The classified settlement.
 * @param {string[]} codes - The provider reader's fixed reason codes.
 * @param {object|null} actor - The requesting administrator or scheduled worker.
 * @returns {string} A bounded, redacted JSON record.
 */
function safeResponse(result, codes, actor) {
  const data = result.response || {};
  const code = WORKER_CODES.includes(result.code) || codes.includes(result.code)
    ? result.code : result.status === 'synced' ? 'matched' : 'provider_error';
  return JSON.stringify({
    code,
    status: ['succeeded', 'COMPLETED', 'REFUNDED', 'PARTIALLY_REFUNDED'].includes(data.status) ? data.status : null,
    http_status: Number.isInteger(data.http_status) && data.http_status >= 100 && data.http_status <= 599 ? data.http_status : null,
    currency: data.currency === 'AUD' ? 'AUD' : null,
    source: ['stripe_intent', 'stripe_charge', 'paypal_order', 'paypal_capture'].includes(data.source) ? data.source : null,
    admin_id: Number.isSafeInteger(actor?.id) && actor.id > 0 ? actor.id : null,
  });
}

/**
 * Stores a single result only if the original booking and queue claim still match.
 *
 * @param {Function} query - The lock-owning session's executor.
 * @param {object} row - The original booking snapshot.
 * @param {object} result - The classified provider result.
 * @param {object} context - The actor, retry jitter and safe reason codes.
 * @returns {Promise<string>} The resulting state or stale when ownership or payment facts changed.
 */
async function record(query, row, result, context) {
  const attempts = Number(row.ss_sync_attempts || 0);
  if (result.status === 'retry' && result.code !== 'awaiting_payment' && attempts >= MAX_ATTEMPTS - 1) {
    result = { status: 'review', code: 'retry_exhausted' };
  }
  const seconds = result.status === 'retry'
    ? Math.min(86400, Math.ceil(60 * (2 ** Math.min(attempts, 11)) * (0.8 + context.random() * 0.4))) : null;
  const paid = result.status === 'synced' ? result : {};
  const values = [paid.provider ?? null, paid.reference ?? null, paid.paid_cents ?? null, paid.fee_cents ?? null,
    paid.net_cents ?? null, result.status, safeResponse(result, context.codes, context.actor), seconds,
    row.id, row.ss_sync_status, attempts, row.source_hash];
  try {
    const updated = await query(`UPDATE dtm_booking b
      SET ss_provider = ?, ss_payment_ref = ?, ss_paid_cents = ?, ss_fee_cents = ?, ss_net_cents = ?,
          ss_sync_status = ?, ss_response = ?, ss_next_sync_at = DATE_ADD(UTC_TIMESTAMP(), INTERVAL ? SECOND),
          ss_sync_at = UTC_TIMESTAMP(), ss_sync_attempts = ss_sync_attempts + 1
      WHERE b.id = ? AND b.ss_sync_status = ? AND b.ss_sync_attempts = ?
        AND ${SOURCE_HASH} = ? AND IS_USED_LOCK(${LOCK}) = CONNECTION_ID()`, values);
    return updated.affectedRows === 1 ? result.status : 'stale';
  } catch (error) {
    if (error.code !== 'ER_DUP_ENTRY' || result.status !== 'synced') throw error;
    return record(query, row, { status: 'review', code: 'shared_capture' }, context);
  }
}

/**
 * Advances only the current batch. An overdue retry or new booking never waits behind the whole history.
 *
 * @param {Function} query - The current connection's SQL executor.
 * @param {object} stats - Mutable, non-identifying batch counts.
 * @param {object} context - Execution deadline, payment reader and audit context.
 * @returns {Promise<void>} Resolves once each completed update is durable.
 */
async function processQueue(query, stats, context) {
  const ids = await queuedIds(query, stats.limit, context.now());
  stats.has_more = ids.length > stats.limit;
  const selected = ids.slice(0, stats.limit);
  if (stats.dry_run || !selected.length) {
    stats.examined = selected.length;
    return;
  }
  const rows = await selectedRows(query, selected);
  stats.stale = selected.length - rows.length;
  stats.examined = stats.stale;
  const skip = rows.filter(row => Number(row.is_deleted) || ['2', '3'].includes(String(row.payment_method)));
  if (skip.length) {
    const result = await query(`UPDATE dtm_booking SET ss_sync_status = 'skipped', ss_sync_at = UTC_TIMESTAMP(),
        ss_next_sync_at = NULL, ss_response = JSON_OBJECT('code', 'not_external')
      WHERE id IN (${skip.map(() => '?').join(',')}) AND (${READY})
        AND (is_deleted <> 0 OR payment_method IN ('2','3')) AND IS_USED_LOCK(${LOCK}) = CONNECTION_ID()`, skip.map(row => row.id));
    stats.skipped = result.affectedRows;
    stats.stale += skip.length - result.affectedRows;
    stats.examined += skip.length;
  }
  for (const row of rows) {
    if (skip.includes(row)) continue;
    const left = context.deadline - context.now();
    if (left <= SQL_MS) break;
    const result = await inspect(row, context.read, Math.min(4500, left - SQL_MS));
    if (context.now() >= context.deadline) break;
    const state = await record(query, row, result, context);
    if (state === 'synced') settlementRevision++;
    stats[state]++;
    stats.examined++;
    context.failures = result.status === 'retry' && result.code !== 'awaiting_payment' ? context.failures + 1 : 0;
    if (context.failures >= 3 || [401, 403, 429].includes(result.response?.http_status)) {
      context.throttled = true;
      break;
    }
  }
  if (stats.examined < selected.length || stats.stale) stats.has_more = true;
}

/**
 * Identifies a job owned by another Node process or by the scheduled task.
 *
 * @returns {Promise<boolean>} Whether the database already has a settlement lock.
 */
async function isBusy() {
  const [[row]] = await sequelize.query(`SELECT /*+ MAX_EXECUTION_TIME(500) */ IS_USED_LOCK(${LOCK}) AS lock_owner`, { useMaster: true });
  if (!row || !Object.hasOwn(row, 'lock_owner')) throw new Error('The sync lock could not be checked.');
  return row.lock_owner != null;
}

/**
 * Invalidates the dashboard's in-process totals when a worker reports newly verified receipts.
 *
 * @returns {void}
 */
function invalidate() {
  settlementRevision++;
}

/**
 * Runs the scheduled and interactive workers against the same lock and indexed queue.
 * One connection owns the lock. Individual writes commit before the next provider call.
 *
 * @param {object} options - Size, admin ID, dry-run flag and optional background callbacks.
 * @param {object} dependencies - Injectable session, timing and provider readers for offline tests.
 * @returns {Promise<object>} Only aggregate counts, status and timing.
 */
async function processBatches({ dryRun, limit, actor, background = false, progress, stopping }, dependencies) {
  const { now = Date.now, random = Math.random, available = availability, session: useSession = session,
    wait = require('node:timers/promises').setTimeout } = dependencies;
  const started = now();
  const zero = { examined: 0, synced: 0, retry: 0, review: 0, skipped: 0, stale: 0 };
  const stats = { status: 'ok', dry_run: dryRun, limit, ...zero, has_more: false, elapsed_ms: 0 };
  if (!await available()) stats.status = 'unavailable';
  else await useSession(async query => {
    if (!dryRun) {
      const [row] = await query(`SELECT GET_LOCK(${LOCK}, 0) AS got`);
      if (Number(row?.got) !== 1) { stats.status = 'busy'; return; }
    }
    try {
      const reader = dryRun || dependencies.readSettlement ? null : require('./finance.provider-reader');
      const context = { actor, now, random, read: dependencies.readSettlement || reader?.readSettlement,
        codes: reader?.RESPONSE_CODES || [], failures: 0, throttled: false };
      do {
        if (stopping?.()) { stats.status = 'paused'; break; }
        context.deadline = (background ? now() : started) + BATCH_MS;
        const batch = { ...zero, dry_run: dryRun, limit, has_more: false };
        await processQueue(query, batch, context);
        for (const key of Object.keys(zero)) stats[key] += batch[key];
        stats.has_more = batch.has_more;
        if (!background) break;
        stats.elapsed_ms = now() - started;
        if (context.throttled || batch.stale || (batch.has_more && !batch.examined)) {
          stats.status = 'paused';
          stats.reason = context.throttled ? 'provider' : 'changed';
          break;
        }
        if (!stats.has_more) { stats.status = 'complete'; break; }
        progress?.({ ...stats, status: 'running' });
        if (stopping?.()) { stats.status = 'paused'; break; }
        // Yield even for wallet-only batches. No transaction or row lock spans this pause.
        await wait(1000);
      } while (stats.has_more);
    } finally {
      if (!dryRun) {
        const [row] = await query(`SELECT RELEASE_LOCK(${LOCK}) AS released`);
        if (Number(row?.released) !== 1) throw new Error('The payment sync lock could not be released.');
      }
    }
  });
  stats.elapsed_ms = now() - started;
  return stats;
}

/**
 * Previews or processes one bounded batch of payment settlements without moving money.
 *
 * @param {object} options - Dry run by default, one to 100 rows and an optional admin actor.
 * @param {object} dependencies - Injectable I/O and timing boundaries for isolated verification.
 * @returns {Promise<object>} Counts only, with a busy or unavailable status when work cannot start.
 */
async function runBatch({ dryRun = true, limit = 25, actor = null } = {}, dependencies = {}) {
  if (typeof dryRun !== 'boolean') throw new TypeError('Dry run must be true or false.');
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new RangeError('Limit must be between 1 and 100.');
  return processBatches({ dryRun, limit, actor }, dependencies);
}

/**
 * Drains ready work on behalf of an authorised administrator, at most 25 visits at a time.
 *
 * @param {object} options - Authenticated actor and optional progress and pause callbacks.
 * @param {object} dependencies - Test boundaries for the database, clock and payment reader.
 * @returns {Promise<object>} Final queue state, with no provider identifiers.
 */
async function runQueue({ actor, progress, stopping }, dependencies = {}) {
  if (!Number.isSafeInteger(actor?.id) || actor.id < 1) throw new TypeError('An administrator is required.');
  return processBatches({ dryRun: false, limit: 25, actor: { id: actor.id }, background: true, progress, stopping }, dependencies);
}

module.exports = { availability, isBusy, runBatch, runQueue, revision, invalidate, WORKER_CODES, SYNCED_SQL };
