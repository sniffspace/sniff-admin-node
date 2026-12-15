const { siteNow } = require("../../helpers/clock.helper");
const { STATUS_SQL } = require("../spaces/spaces.queries");

const VERIFIED = "(u.mobileverification = '1' AND u.emailverification = '1' AND u.idverification = '1' AND u.isgreenidverified = '1')";
const USER_STATUS = `(CASE WHEN u.is_deleted = '1' THEN 'deleted' WHEN COALESCE(u.active, '0') <> '1' THEN 'suspended'
  WHEN ${VERIFIED} THEN 'verified' ELSE 'unverified' END)`;
const HOST = "u.account_type IN ('space', 'both')";
const GUEST = "u.account_type IN ('dog', 'both')";
const OWN_SPACE = "s.userid = u.id AND s.is_deleted IS NULL";
const SPACE_STATUS = `(CASE WHEN ${STATUS_SQL.live} THEN 'active' ELSE 'disabled' END)`;
const VISIT = "b.is_deleted = 0 AND b.booking_status IN ('1', '4')";
const GUEST_BOOKINGS = `(SELECT COUNT(*) FROM dtm_booking b WHERE b.user_id = u.id AND ${VISIT})`;
const HOST_BOOKINGS = `(SELECT COUNT(*) FROM dtm_booking b JOIN dtm_spaces s ON s.id = b.space_id
  WHERE b.space_owner_id = u.id AND ${OWN_SPACE} AND ${VISIT})`;

// Resolve the latest ID through the (userid, id) index, then read that one ledger row by primary key.
const GUEST_WALLET = `CASE WHEN ${GUEST} THEN COALESCE((SELECT ROUND(t.balance * 100)
  FROM dtm_dog_transaction t WHERE t.id = (SELECT MAX(x.id) FROM dtm_dog_transaction x WHERE x.userid = u.id)), 0) END`;
const HOST_WALLET = `CASE WHEN ${HOST} THEN COALESCE((SELECT ROUND(t.balance * 100)
  FROM dtm_transaction t WHERE t.id = (SELECT MAX(x.id) FROM dtm_transaction x WHERE x.userid = u.id)), 0) END`;
const SORTS = Object.freeze({
  guest_bookings: GUEST_BOOKINGS,
  space_bookings: HOST_BOOKINGS,
  guest_wallet: GUEST_WALLET,
  host_wallet: HOST_WALLET,
  // Stack order matches details(). The first displayed dog or listing anchors its customer's position.
  dog_ids: `(SELECT COALESCE(LOWER(NULLIF(d.name, '')), CONCAT('dog ', COALESCE(NULLIF(d.dogid, 0), d.id)))
    FROM dtm_dogs d WHERE d.userid = u.id ORDER BY d.id DESC LIMIT 1)`,
  space_id: `(SELECT CAST(COALESCE(NULLIF(s.space_id, 0), s.id) AS UNSIGNED)
    FROM dtm_spaces s WHERE ${OWN_SPACE} ORDER BY s.id LIMIT 1)`,
  space_status: `(SELECT ${SPACE_STATUS} FROM dtm_spaces s WHERE ${OWN_SPACE} ORDER BY s.id LIMIT 1)`,
  user_status: USER_STATUS,
});
const NULLABLE = new Set(["guest_wallet", "host_wallet", "dog_ids", "space_id", "space_status"]);

/**
 * Keeps restricted details and even their sort order behind the corresponding read permissions.
 *
 * @param {string[]} permissions - The authenticated admin's permissions.
 * @returns {object} The capabilities for the Users overview.
 */
function capabilities(permissions) {
  return {
    finance: permissions.includes("finance.view"),
    dogs: permissions.includes("dogs.view"),
    spaces: permissions.includes("spaces.view"),
    edit: permissions.includes("customers.edit"),
  };
}

/**
 * Checks whether selecting a related field would reveal a restricted record.
 *
 * @param {object} query - Validated list filters and order.
 * @param {object} access - The admin's capabilities.
 * @returns {boolean} Whether a required permission is missing.
 */
function restricted(query, access) {
  return (!access.finance && ["guest_wallet", "host_wallet"].includes(query.sort)) ||
    (!access.dogs && query.sort === "dog_ids") ||
    (!access.spaces && (Boolean(query.space_status) || ["space_id", "space_status"].includes(query.sort)));
}

/**
 * Returns the customer website's public registration page when it is configured.
 *
 * @param {object} access - The admin's capabilities.
 * @returns {string|null} The registration URL without credentials, query or fragments.
 */
function registrationUrl(access) {
  if (!access.edit) return null;
  try {
    const base = new URL(process.env.FRONTEND_BASE_URL);
    if (!["http:", "https:"].includes(base.protocol) || base.username || base.password || base.search || base.hash) return null;
    return new URL("/create-account", base.origin).href;
  } catch {
    return null;
  }
}

/**
 * Applies the same account and listing predicates to pages, summaries and masked CSV downloads.
 *
 * @param {object} filters - The validated filters.
 * @param {string[]} where - Existing account predicates.
 * @param {object} replacements - Bound parameters for the list.
 * @returns {void}
 */
function addFilters(filters, where, replacements) {
  if (filters.user_status) {
    where.push(`${USER_STATUS} = :userStatus`);
    replacements.userStatus = filters.user_status;
  }
  if (filters.space_status === "none") {
    where.push(HOST, `NOT EXISTS (SELECT 1 FROM dtm_spaces s WHERE ${OWN_SPACE})`);
  } else if (filters.space_status) {
    where.push(`EXISTS (SELECT 1 FROM dtm_spaces s WHERE ${OWN_SPACE} AND ${SPACE_STATUS} = :spaceStatus)`);
    replacements.spaceStatus = filters.space_status;
  }
}

/**
 * Limits indexed per-account reads to the page unless their value is the chosen sort.
 *
 * @param {object} access - The admin's capabilities.
 * @returns {string} Additional columns for the overview only.
 */
function columns(access) {
  const wallets = access.finance ? `, ${GUEST_WALLET} AS guest_wallet_cents, ${HOST_WALLET} AS host_wallet_cents` : "";
  return `, ${USER_STATUS} AS user_status, ${GUEST_BOOKINGS} AS guest_bookings, ${HOST_BOOKINGS} AS space_bookings${wallets}`;
}

const WALLET_JOINS = `
  LEFT JOIN (SELECT userid, MAX(id) AS last_id FROM dtm_dog_transaction GROUP BY userid) guest_last ON guest_last.userid = u.id
  LEFT JOIN dtm_dog_transaction guest ON guest.id = guest_last.last_id
  LEFT JOIN (SELECT userid, MAX(id) AS last_id FROM dtm_transaction GROUP BY userid) host_last ON host_last.userid = u.id
  LEFT JOIN dtm_transaction host ON host.id = host_last.last_id`;
const WALLET_TOTALS = `,
  SUM(CASE WHEN ${GUEST} AND guest.balance > 0 THEN ROUND(guest.balance * 100) ELSE 0 END) AS guest_wallet_cents,
  SUM(CASE WHEN ${GUEST} AND guest.balance > 0 THEN 1 ELSE 0 END) AS guest_wallet_users,
  SUM(CASE WHEN ${HOST} AND host.balance > 0 THEN ROUND(host.balance * 100) ELSE 0 END) AS host_wallet_cents,
  SUM(CASE WHEN ${HOST} AND host.balance > 0 THEN 1 ELSE 0 END) AS host_wallet_users`;

/**
 * Replaces the plain page count with one aggregate over the same matching customers.
 *
 * @param {Function} select - The module's bound, time-limited query runner.
 * @param {string} where - Customer scope, search and filters.
 * @param {object} replacements - Bound parameters for those filters.
 * @param {object} access - The admin's capabilities.
 * @returns {Promise<object>} Matching counts, growth from a known baseline and positive balances in cents.
 */
async function summary(select, where, replacements, access) {
  const now = siteNow();
  const [row] = await select(
    `SELECT COUNT(*) AS total, SUM(CASE WHEN ${VERIFIED} THEN 1 ELSE 0 END) AS verified,
            SUM(u.created_date >= :monthStart AND u.created_date <= :now) AS joined_this_month,
            SUM(u.created_date >= '1000-01-01' AND u.created_date < :monthStart) AS previous_users
            ${access.finance ? WALLET_TOTALS : ""}
       FROM dtm_user u ${access.finance ? WALLET_JOINS : ""}
      WHERE ${where}`,
    { ...replacements, now, monthStart: now.slice(0, 7) + "-01" },
  );
  const total = Number(row.total);
  const verified = Number(row.verified || 0);
  const joined = Number(row.joined_this_month || 0);
  const previous = Number(row.previous_users || 0);
  return {
    total, verified, unverified: total - verified, joined_this_month: joined,
    growth_this_month_pct: previous ? Math.round(joined * 1000 / previous) / 10 : null,
    guest_wallet_cents: access.finance ? Number(row.guest_wallet_cents || 0) : null,
    guest_wallet_users: access.finance ? Number(row.guest_wallet_users || 0) : null,
    host_wallet_cents: access.finance ? Number(row.host_wallet_cents || 0) : null,
    host_wallet_users: access.finance ? Number(row.host_wallet_users || 0) : null,
  };
}

/**
 * Fetches the two one-to-many lists independently so multiple dogs never multiply space or booking totals.
 *
 * @param {Function} select - The module's bound, time-limited query runner.
 * @param {object[]} rows - Customers on the requested page only.
 * @param {object} access - The admin's capabilities.
 * @returns {Promise<Map<number, object>>} Additional list fields keyed by customer ID.
 */
async function details(select, rows, access) {
  const byId = new Map(rows.map(row => [Number(row.id), {
    user_status: row.user_status, guest_bookings: Number(row.guest_bookings), space_bookings: Number(row.space_bookings),
    guest_wallet_cents: access.finance && row.guest_wallet_cents != null ? Number(row.guest_wallet_cents) : null,
    host_wallet_cents: access.finance && row.host_wallet_cents != null ? Number(row.host_wallet_cents) : null,
    dog_count: access.dogs ? 0 : null, dogs: [], dog_ids: [], spaces: [],
  }]));
  if (!rows.length) return byId;
  const params = { ids: [...byId.keys()] };
  const [dogs, spaces] = await Promise.all([
    access.dogs ? select(
      // Match the Dogs list's owner filter (including drafts) and default newest-first order.
      // Rank only keys so the database retrieves at most two names per account.
      `SELECT d.id, d.userid, d.dogid, d.name, preview.dog_count
         FROM (SELECT d.id, d.userid, COUNT(*) OVER (PARTITION BY d.userid) AS dog_count,
                      ROW_NUMBER() OVER (PARTITION BY d.userid ORDER BY d.id DESC) AS position_no
                 FROM dtm_dogs d WHERE d.userid IN (:ids)) preview
         JOIN dtm_dogs d ON d.id = preview.id
        WHERE preview.position_no <= 2
        ORDER BY preview.userid, preview.position_no`, params,
    ) : [],
    access.spaces ? select(
      `SELECT s.id, s.userid, s.space_id, s.name, ${SPACE_STATUS} AS status,
              (SELECT COUNT(*) FROM dtm_booking b WHERE b.space_id = s.id AND b.space_owner_id = s.userid AND ${VISIT}) AS bookings
         FROM dtm_spaces s WHERE s.userid IN (:ids) AND s.is_deleted IS NULL ORDER BY s.userid, s.id`, params,
    ) : [],
  ]);
  for (const d of dogs) {
    const account = byId.get(Number(d.userid));
    account.dog_count = Number(d.dog_count);
    account.dog_ids.push(Number(d.id));
    account.dogs.push({ id: Number(d.id), dogid: Number(d.dogid) || null, name: d.name || "" });
  }
  for (const s of spaces) {
    byId.get(Number(s.userid)).spaces.push({
      id: Number(s.id), space_no: Number(s.space_id) || null, name: s.name || "", status: s.status, bookings: Number(s.bookings),
    });
  }
  return byId;
}

module.exports = { VERIFIED, SORTS, NULLABLE, capabilities, restricted, registrationUrl, addFilters, columns, summary, details };
