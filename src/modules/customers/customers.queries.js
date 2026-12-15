// Customers: the SQL. Read-only except the flag update, every value bound.
// A customer is a dtm_user whose role is the customer role (access_level
// 'front'); admins are managed in their own module.
const { sequelize } = require("../../bootstrap/database");
const { positiveInt } = require("../../config/env");
const { utcNow } = require("../../helpers/clock.helper");
const { customerRollIds, forgetRolls, customerSql, notDeletedSql } = require("../../helpers/customer-rule.helper");
const overview = require("./customers.overview");
const { select: timedSelect, boundedInt } = require("../logs/logs.queries");

/* A Date bound into a RAW query is written in the machine's own time zone, not the
   connection's UTC (proven on the throwaway copy: an IST box wrote 15:32 for 10:02 UTC).
   These columns are UTC (the app writes them through Sequelize models), so raw
   writes pass the UTC text instead. */
const utc = (date) => utcNow(date instanceof Date ? date : new Date(date));

/* isonline is an int, islogout an enum('1','0') - always the STRINGS for islogout (a number is an ENUM index). */
const ONLINE_SQL = "UPDATE dtm_user SET isonline = 1, islogout = '0' WHERE id = :id";
const OFFLINE_SQL = "UPDATE dtm_user SET isonline = 0, islogout = '1' WHERE id = :id";

const hint = () => `/*+ MAX_EXECUTION_TIME(${positiveInt(process.env.LIST_QUERY_TIMEOUT_MS, 8000)}) */`;
const select = async (sql, replacements = {}) => {
  const [rows] = await sequelize.query(sql.replace("SELECT", `SELECT ${hint()}`), { replacements });
  return rows;
};

/**
 * Caps every list, overview, export and hover statement in the database itself.
 *
 * @param {string} sql - A trusted SELECT with bound values.
 * @param {object} replacements - Values for the named placeholders.
 * @param {number} [remainingMs] - Time remaining for a batched read.
 * @returns {Promise<object[]>} The result of the read-only statement.
 */
async function readPage(sql, replacements, remainingMs = 750) {
  const ms = Math.min(remainingMs, boundedInt(process.env.LIST_QUERY_TIMEOUT_MS, 750, 750));
  const [rows] = await sequelize.query(timedSelect(sql.replace(/^SELECT\s+/, ""), ms), { replacements });
  return rows;
}

/* Sortable columns -> the SQL they sort by. Only these names ever reach ORDER BY
   (myAdmin pasted the request's o_field straight into SQL). */
/* Sort names are the list row's field names, so a table column sorts by its own key.
   Coded columns sort by the WORD shown on screen (A-Z), not by the stored code. */
const SORTS = Object.freeze({
  ...overview.SORTS,
  id: "u.id",
  firstname: "u.firstname",
  created_date: "u.created_date",
  last_login_time: "u.last_login_time",
  account_label: "(CASE u.account_type WHEN 'dog' THEN 1 WHEN 'both' THEN 2 WHEN 'space' THEN 3 ELSE 4 END)",
  sign_in: "(CASE u.sso WHEN '3' THEN 1 WHEN '0' THEN 2 WHEN '2' THEN 3 WHEN '1' THEN 4 ELSE 2 END)",
  verified: overview.VERIFIED,
  active: "(CASE WHEN u.is_deleted = '1' THEN 3 WHEN u.active = '1' THEN 1 ELSE 2 END)",
});

const NULLABLE_SORTS = Object.freeze(["u.last_login_time", "u.created_date", "u.firstname"]);

/* u.email / u.lastname / u.mobile are the MASKED copies live itself stores
   ("jo***********@g****.com", "W********", "04******75"). They are what every
   screen shows until the admin enters an access code; the real values then come
   from the identity store (CHANGE-2820, the old admin's own behaviour). */
const LIST_COLUMNS = `u.id, u.firstname, u.lastname AS masked_lastname, u.email AS masked_email, u.mobile AS masked_mobile,
  u.state, u.account_type, u.user_type, u.sso,
  u.active, u.is_deleted, u.deletion_permanent_at, u.mobileverification, u.emailverification, u.idverification,
  u.isgreenidverified, u.is_2fa_enable, u.profile_completed, u.newsletter_subscribe, u.created_date, u.last_login_time,
  u.deletion_requested_at, u.deletion_purged_at`;

/**
 * Builds the WHERE for the list from already-validated filters.
 * `f.roll_ids` are the customer roles (customerRollIds); people with no role are customers too (the app's rule).
 * @returns {{where: string, replacements: object}}
 */
const buildWhere = (f) => {
  const replacements = {};
  const where = [];
  const who = customerSql("u", f.roll_ids);
  where.push(who.sql);
  Object.assign(replacements, who.replacements);
  overview.addFilters(f, where, replacements);

  /* No status chosen lists every account, deleted ones included (owner, 3 Dec 2026): the screen
     highlights deleted and deactivated rows instead of hiding them. A chosen status still splits
     that set exactly, so a deleted account is only ever "Deleted", whatever its switch says. */
  if (f.status === "deleted") where.push("u.is_deleted = '1'");
  else if (f.status === "active" || f.status === "deactivated") {
    /* Only an explicit '1' is deleted: a few real rows hold an empty value, and they are live accounts. */
    where.push(notDeletedSql("u"));
    where.push(f.status === "active" ? "u.active = '1'" : "u.active = '0'");
  }
  if (f.verified === "1") where.push(overview.VERIFIED);
  if (f.verified === "0") where.push(`COALESCE(${overview.VERIFIED}, 0) = 0`);
  /* Each of these three filters returns exactly the rows the list labels that way (owner, 30 Nov
     2026: no mismatch anywhere). The list shows a dash for an account type that is not dog, space or
     both, "Personal" for every kind that is not business, and "Email code" for every sign-in value
     that is not Google, Facebook or Apple - so an empty or unknown stored value belongs to that
     choice, not to none of them. */
  if (f.account_type && f.account_type.length) {
    const named = f.account_type.filter((a) => a !== "none");
    const any = [];
    if (named.length) {
      any.push("u.account_type IN (:accountTypes)");
      replacements.accountTypes = named;
    }
    if (f.account_type.includes("none")) any.push("u.account_type IS NULL OR u.account_type NOT IN ('dog', 'space', 'both')");
    where.push(any.length > 1 ? `(${any.join(" OR ")})` : `(${any[0]})`);
  }
  if (f.user_type === "1") where.push("u.user_type = '1'");
  if (f.user_type === "2") where.push("(u.user_type IS NULL OR u.user_type <> '1')");
  if (f.sign_in && f.sign_in.length) {
    const named = f.sign_in.filter((s) => s !== "0");
    const any = [];
    if (named.length) {
      any.push("u.sso IN (:sso)");
      replacements.sso = named;
    }
    if (f.sign_in.includes("0")) any.push("u.sso IS NULL OR u.sso NOT IN ('1', '2', '3')");
    where.push(any.length > 1 ? `(${any.join(" OR ")})` : `(${any[0]})`);
  }
  if (f.two_fa) {
    where.push("u.is_2fa_enable = :twoFa");
    replacements.twoFa = f.two_fa;
  }
  if (f.newsletter) {
    where.push(f.newsletter === "1" ? "u.newsletter_subscribe = 1" : "(u.newsletter_subscribe = 0 OR u.newsletter_subscribe IS NULL)");
  }
  if (f.state_spellings && f.state_spellings.length) {
    where.push("LOWER(TRIM(u.state)) IN (:stateSpellings)");
    replacements.stateSpellings = f.state_spellings;
  }
  if (f.joined_from) {
    where.push("u.created_date >= :joinedFrom");
    replacements.joinedFrom = f.joined_from;
  }
  if (f.joined_to_exclusive) {
    where.push("u.created_date < :joinedTo");
    replacements.joinedTo = f.joined_to_exclusive;
  }
  if (f.login_from) {
    where.push("u.last_login_time >= :loginFrom");
    replacements.loginFrom = f.login_from;
  }
  if (f.login_to_exclusive) {
    where.push("u.last_login_time < :loginTo");
    replacements.loginTo = f.login_to_exclusive;
  }
  if (f.never_signed_in) where.push("u.last_login_time IS NULL");

  /* Search: the id, part of the first name (stored in clear), or the people the
     sign-in service matched by their whole email / mobile / surname. */
  if (f.account_id) {
    where.push("u.id = :accountId");
    replacements.accountId = f.account_id;
  } else if (f.search) {
    const any = ["u.firstname LIKE :like COLLATE utf8mb4_unicode_ci"];
    replacements.like = `%${f.search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    if (/^\d{1,10}$/.test(f.search)) {
      any.push("u.id = :searchId");
      replacements.searchId = Number(f.search);
    }
    if (f.search_ids && f.search_ids.length) {
      any.push("u.id IN (:searchIds)");
      replacements.searchIds = f.search_ids;
    }
    /* Several words: each must match the first name, or the surname / email / mobile ids found for it. */
    if (f.search_words && f.search_words.length >= 2) {
      const all = f.search_words.map((w, i) => {
        replacements[`wordLike${i}`] = `%${w.word.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
        if (!w.ids.length) return `u.firstname LIKE :wordLike${i} COLLATE utf8mb4_unicode_ci`;
        replacements[`wordIds${i}`] = w.ids;
        return `(u.firstname LIKE :wordLike${i} COLLATE utf8mb4_unicode_ci OR u.id IN (:wordIds${i}))`;
      });
      any.push(`(${all.join(" AND ")})`);
    }
    where.push(`(${any.join(" OR ")})`);
  }
  return { where: where.join(" AND "), replacements };
};

const queries = {
  async list(filters, { sort, order, limit, offset }, access = null) {
    const { where, replacements } = buildWhere({ ...filters, roll_ids: await customerRollIds() });
    const dir = order === "asc" ? "ASC" : "DESC";
    const column = SORTS[sort] || "u.id";
    /* Empty values (never signed in) always go last, whichever way the column is sorted;
       id breaks every tie so a row never jumps between pages. */
    const nullsLast =
      sort === "account_label"
        ? "(u.account_type IS NULL OR u.account_type = ''), "
        : NULLABLE_SORTS.includes(column) || overview.NULLABLE.has(sort)
          ? column === "u.firstname"
            ? `(${column} IS NULL OR ${column} = ''), `
            : `(${column} IS NULL), `
          : "";
    const orderBy = column === "u.id" ? `u.id ${dir}` : `${nullsLast}${column} ${dir}, u.id ${dir}`;
    const from = "FROM dtm_user u";
    const [rows, count] = await Promise.all([
      readPage(`SELECT ${LIST_COLUMNS}${access ? overview.columns(access) : ""} ${from} WHERE ${where} ORDER BY ${orderBy} LIMIT :limit OFFSET :offset`, { ...replacements, limit, offset }),
      access ? overview.summary(readPage, where, replacements, access)
        : readPage(`SELECT COUNT(*) AS total ${from} WHERE ${where}`, replacements).then(([row]) => row),
    ]);
    return { rows, total: Number(count.total), ...(access ? { summary: count } : {}) };
  },

  /**
   * Reads the optional Users overview details for this page.
   *
   * @param {object[]} rows - Matching customers.
   * @param {object} access - The admin's capabilities.
   * @returns {Promise<Map<number, object>>} The page's additional fields.
   */
  overviewDetails(rows, access) {
    return overview.details(readPage, rows, access);
  },

  /**
   * Checks the customer and, when supplied, ownership of the requested host listing.
   *
   * @param {number} id - Customer ID.
   * @param {object} filter - Validated booking scope.
   * @returns {Promise<boolean>} Whether the account and host listing are in scope.
   */
  async upcomingScope(id, { role, space_id }) {
    const who = customerSql("u", await customerRollIds());
    const owned = role === "host" && space_id
      ? "AND EXISTS (SELECT 1 FROM dtm_spaces s WHERE s.id = :spaceId AND s.userid = u.id AND s.is_deleted IS NULL)" : "";
    const [row] = await readPage(`SELECT u.id FROM dtm_user u WHERE u.id = :id AND ${who.sql} ${owned}`,
      { ...who.replacements, id, spaceId: space_id });
    return Boolean(row);
  },

  /**
   * Reads a bounded batch of candidate visits without any names or contact details of participants.
   *
   * @param {number} id - Customer ID.
   * @param {object} filter - Validated booking scope.
   * @param {object} paging - The first possible local day, last row ID, read limit and time budget.
   * @returns {Promise<object[]>} Confirmed visits with their space clock context.
   */
  upcomingBatch(id, { role, space_id }, { firstDay, afterId, limit, remainingMs }) {
    const account = role === "host" ? "b.space_owner_id = :id AND s.userid = :id AND s.is_deleted IS NULL" : "b.user_id = :id";
    const space = space_id ? "AND b.space_id = :spaceId" : "";
    return readPage(
      `SELECT b.id, b.booking_id, b.space_id, b.space_name, b.booking_date, b.checkin_time, b.checkout_time,
              b.booking_time_zone, s.state, s.latitude, s.longitude, h.usertimezone AS hostUserTimeZone
         FROM dtm_booking b
         LEFT JOIN dtm_spaces s ON s.id = b.space_id
         LEFT JOIN dtm_user h ON h.id = b.space_owner_id
        WHERE ${account} ${space} AND b.booking_status = '1' AND b.is_deleted = 0
          AND b.booking_date >= :firstDay AND b.id > :afterId
        ORDER BY b.id LIMIT :limit`, { id, spaceId: space_id, firstDay, afterId, limit }, remainingMs,
    );
  },

  /** How many customers the filters match (the export checks this before it starts). */
  async count(filters) {
    const { where, replacements } = buildWhere({ ...filters, roll_ids: await customerRollIds() });
    const [row] = await readPage(`SELECT COUNT(*) AS total FROM dtm_user u WHERE ${where}`, replacements);
    return Number(row.total);
  },

  async one(id) {
    const [row] = await select(
      `SELECT ${LIST_COLUMNS}, u.suburb, u.postcode, u.gender, u.business_name, u.abn, u.profile_completed_at, u.updated_date, u.roll_id,
              CASE WHEN u.roll_id = 0 OR u.roll_id IS NULL THEN 'front' ELSE r.access_level END AS access_level
         FROM dtm_user u LEFT JOIN dtm_rolls r ON r.id = u.roll_id
        WHERE u.id = :id`,
      { id },
    );
    return row || null;
  },

  /** The record's related counts - each through an existing index (userid / user_id / space_owner_id). */
  async counts(id) {
    const [[dogs], [spaces], guest, host] = await Promise.all([
      select("SELECT COUNT(*) AS total, SUM(d.isactive = 1 AND d.suspend = '0') AS active FROM dtm_dogs d WHERE d.userid = :id AND d.draft = 0", { id }),
      select(
        `SELECT COUNT(*) AS total,
                SUM(s.isactive = 1 AND s.isdraft = 0 AND EXISTS (SELECT 1 FROM dtm_calender c WHERE c.space_id = s.id)
                    AND (s.sunday='1' OR s.monday='1' OR s.tuesday='1' OR s.wednesday='1' OR s.thursday='1' OR s.friday='1' OR s.saturday='1')) AS live
           FROM dtm_spaces s WHERE s.userid = :id AND s.is_deleted IS NULL`,
        { id },
      ),
      select("SELECT b.booking_status AS status, COUNT(*) AS n FROM dtm_booking b WHERE b.user_id = :id AND b.is_deleted = 0 GROUP BY b.booking_status", { id }),
      select("SELECT b.booking_status AS status, COUNT(*) AS n FROM dtm_booking b WHERE b.space_owner_id = :id AND b.is_deleted = 0 GROUP BY b.booking_status", { id }),
    ]);
    const byStatus = (rows) => {
      const m = Object.fromEntries(rows.map((r) => [String(r.status), Number(r.n)]));
      return { upcoming: m["1"] || 0, cancelled: m["3"] || 0, completed: m["4"] || 0 };
    };
    return {
      dogs: { total: Number(dogs.total), active: Number(dogs.active || 0) },
      spaces: { total: Number(spaces.total), live: Number(spaces.live || 0) },
      bookings_as_guest: byStatus(guest),
      bookings_as_host: byStatus(host),
    };
  },

  /* ---------------- deletion (the app's own concept: securitySetting.helper scheduleAccountDeletion) ---------------- */

  /** Bookings still to happen where the person is the guest OR the host - deletion is refused while any exist. */
  async activeBookings(id) {
    return select(
      `SELECT b.booking_id, b.booking_date, b.checkin_time, b.space_name, b.user_id, b.space_owner_id, b.user_name, b.space_owner_name
         FROM dtm_booking b
        WHERE (b.user_id = :id OR b.space_owner_id = :id) AND b.booking_status = '1'
        ORDER BY b.booking_date ASC
        LIMIT 20`,
      { id },
    );
  },

  /** The host's wallet: the balance on their latest dtm_transaction row (index (userid, id)). */
  async walletBalanceCents(id) {
    const [row] = await select("SELECT ROUND(t.balance * 100) AS cents FROM dtm_transaction t WHERE t.userid = :id ORDER BY t.id DESC LIMIT 1", { id });
    return row ? Number(row.cents) || 0 : 0;
  },

  /** Grace days from the same setting the app reads (dtm_configuration), 7 when absent. */
  async graceDays() {
    const [row] = await select("SELECT config_value AS v FROM dtm_configuration WHERE config_key = 'DELETE_ACCOUNT_PERMANENT_AFTER_DAYS' LIMIT 1");
    const n = Number(row && row.v);
    return Number.isInteger(n) && n > 0 ? n : 7;
  },

  /**
   * Marks the account deleted (compare-and-set: only a live account) and ends every
   * app sign-in, in one transaction. The dates are written as the app writes them
   * (Date objects through the UTC connection). Returns false when it was not live.
   *
   * Differences from the app's own delete, on purpose (owner: nothing may be sent):
   * the three deletion-reminder guards are stamped, so the app's reminder crons
   * never email, text or push this person; and newsletter_subscribe is left alone -
   * the app's purge removes the person from the mailing list itself.
   */
  async scheduleDeletion(id, { requestedAt, permanentAt }) {
    return sequelize.transaction(async (transaction) => {
      const [, meta] = await sequelize.query(
        `UPDATE dtm_user
            SET is_deleted = '1', deletion_requested_at = :requestedAt, deletion_permanent_at = :permanentAt,
                deletion_reminder_sent_at = :requestedAt, deletion_reminder_sms_sent_at = :requestedAt,
                deletion_reminder_push_sent_at = :requestedAt
          WHERE id = :id AND (is_deleted <> '1' OR is_deleted IS NULL) AND deletion_purged_at IS NULL`,
        { replacements: { id, requestedAt: utc(requestedAt), permanentAt: utc(permanentAt) }, transaction },
      );
      if (!meta || meta.affectedRows !== 1) return false;
      await sequelize.query("DELETE FROM dtm_login_tokens WHERE user_id = :id", { replacements: { id }, transaction });
      await sequelize.query("DELETE FROM dtm_user_sessions WHERE user_id = :id", { replacements: { id }, transaction });
      await sequelize.query(OFFLINE_SQL, { replacements: { id }, transaction });
      return true;
    });
  },

  /** An account already in its grace period: bring the permanent date forward to now. */
  async deleteNow(id, permanentAt) {
    const [, meta] = await sequelize.query(
      "UPDATE dtm_user SET deletion_permanent_at = :permanentAt WHERE id = :id AND is_deleted = '1' AND deletion_purged_at IS NULL",
      { replacements: { id, permanentAt: utc(permanentAt) } },
    );
    return Boolean(meta && meta.affectedRows === 1);
  },

  /** Undo a deletion that has not been purged yet. */
  async restore(id) {
    const [, meta] = await sequelize.query(
      `UPDATE dtm_user
          SET is_deleted = '0', deletion_requested_at = NULL, deletion_permanent_at = NULL,
              deletion_reminder_sent_at = NULL, deletion_reminder_sms_sent_at = NULL, deletion_reminder_push_sent_at = NULL
        WHERE id = :id AND is_deleted = '1' AND deletion_purged_at IS NULL`,
      { replacements: { id } },
    );
    return Boolean(meta && meta.affectedRows === 1);
  },

  /* ---------------- messages the person was sent ---------------- */

  /** Emails (dtm_email_logs) newest first, keyset on id through (user_id, id). */
  async emails(id, before, limit) {
    return select(
      `SELECT e.id, e.subject, e.email_type, e.status, e.error_message, e.createdAt AS at
         FROM dtm_email_logs e WHERE e.user_id = :id ${before ? "AND e.id < :before" : ""}
        ORDER BY e.id DESC LIMIT :limit`,
      { id, before, limit },
    );
  },

  /** Text messages (dtm_sms_logs), same shape. */
  async sms(id, before, limit) {
    return select(
      `SELECT s.id, s.message, s.sms_type, s.status, s.error_message, s.createdAt AS at
         FROM dtm_sms_logs s WHERE s.user_id = :id ${before ? "AND s.id < :before" : ""}
        ORDER BY s.id DESC LIMIT :limit`,
      { id, before, limit },
    );
  },

  /**
   * The old site's cron markers (dtm_user_notification: one row per reminder a
   * cron sent). The type list puts the index (notifcation_type, user_id, ...) to
   * work - user_id alone has no index. Type 8 (booking reminder 24 hours before)
   * stores the guest in user_id and the host in dog_id, so the host's copy is
   * found by the second half.
   */
  async cronMarkers(id, types, before, limit) {
    const keyset = before ? "AND n.id < :before" : "";
    return select(
      `SELECT m.*, b.booking_time_zone, s.id AS linked_space_id, s.state, s.latitude, s.longitude, h.usertimezone AS hostUserTimeZone
       FROM (SELECT markers.* FROM (
         SELECT n.id, n.notifcation_type AS type, n.book_id, n.dog_id, n.created_date AS at, 'user' AS side
           FROM dtm_user_notification n WHERE n.notifcation_type IN (:types) AND n.user_id = :id ${keyset}
         UNION ALL
         SELECT n.id, n.notifcation_type AS type, n.book_id, n.dog_id, n.created_date AS at, 'host' AS side
           FROM dtm_user_notification n WHERE n.notifcation_type = 8 AND n.dog_id = :id AND n.user_id <> :id ${keyset}
       ) markers ORDER BY markers.id DESC LIMIT :limit) m
       LEFT JOIN dtm_booking b ON m.type IN (6, 7, 8, 16, 17) AND b.id = m.book_id AND (b.user_id = :id OR b.space_owner_id = :id)
       LEFT JOIN dtm_spaces s ON s.id = CASE WHEN m.type IN (5, 13, 14) AND COALESCE(m.book_id, 0) = 0 THEN m.dog_id ELSE b.space_id END
         AND (b.id IS NOT NULL OR s.userid = :id)
       LEFT JOIN dtm_user h ON h.id = s.userid
       ORDER BY m.id DESC`,
      { id, types, before, limit },
    );
  },

  /**
   * One chunk of the CSV export: the list's WHERE plus a keyset on id, so each
   * chunk is a primary-key range read however deep the export goes.
   */
  async exportChunk(filters, { afterId, ascending, limit }) {
    const { where, replacements } = buildWhere({ ...filters, roll_ids: await customerRollIds() });
    const keyset = afterId ? (ascending ? "AND u.id > :afterId" : "AND u.id < :afterId") : "";
    return readPage(
      `SELECT ${LIST_COLUMNS}, u.suburb, u.postcode, u.business_name, u.abn
         FROM dtm_user u
        WHERE ${where} ${keyset}
        ORDER BY u.id ${ascending ? "ASC" : "DESC"} LIMIT :limit`,
      { ...replacements, afterId, limit },
    );
  },

  /** The customer edit's main-row write; only these columns can ever be named. */
  async updateProfile(id, fields) {
    const allowed = ["firstname", "lastname", "mobile", "countrycode", "state", "account_type", "user_type", "abn", "business_name", "updated_date", "updated_by", "admin_update_by_date"];
    const keys = Object.keys(fields).filter((k) => allowed.includes(k));
    if (!keys.length) return 0;
    const [, meta] = await sequelize.query(`UPDATE dtm_user SET ${keys.map((k) => `\`${k}\` = :${k}`).join(", ")} WHERE id = :id`, {
      replacements: { ...Object.fromEntries(keys.map((k) => [k, fields[k]])), id },
    });
    return meta && typeof meta.affectedRows === "number" ? meta.affectedRows : 1;
  },

  /* ---------------- sessions (dtm_login_tokens: one row per signed-in device) ---------------- */

  /** Every app sign-in of this person, with the device it belongs to (index (user_id, device_uid) on both tables). */
  async sessions(id) {
    return select(
      `SELECT t.id, t.device_uid, t.expires_at, d.device_name, d.nickname, d.platform, d.device_type, d.model_name, d.last_active_at, d.createdAt AS first_seen
         FROM dtm_login_tokens t
         LEFT JOIN dtm_devices d ON d.user_id = t.user_id AND d.device_uid = t.device_uid
        WHERE t.user_id = :id
        ORDER BY t.expires_at DESC
        LIMIT 100`,
      { id },
    );
  },

  /**
   * Ends one session (sessionId) or all of them (null), then sets isonline /
   * islogout from what is left - the app's onlineState rule, which the old
   * site's host-message SMS cron reads. Returns how many sessions ended.
   */
  async signOut(id, sessionId) {
    return sequelize.transaction(async (transaction) => {
      const [, meta] = await sequelize.query(
        sessionId ? "DELETE FROM dtm_login_tokens WHERE id = :sessionId AND user_id = :id" : "DELETE FROM dtm_login_tokens WHERE user_id = :id",
        { replacements: { id, sessionId }, transaction },
      );
      if (!sessionId) await sequelize.query("DELETE FROM dtm_user_sessions WHERE user_id = :id", { replacements: { id }, transaction });
      const [[left]] = await sequelize.query("SELECT COUNT(*) AS n FROM dtm_login_tokens WHERE user_id = :id AND expires_at > UTC_TIMESTAMP()", {
        replacements: { id },
        transaction,
      });
      await sequelize.query(Number(left.n) > 0 ? ONLINE_SQL : OFFLINE_SQL, { replacements: { id }, transaction });
      return meta && typeof meta.affectedRows === "number" ? meta.affectedRows : 0;
    });
  },

  /* ---------------- bank details (main table holds masked copies) ---------------- */

  async bankAccounts(id) {
    return select(
      /* display_data is the masked copy the app itself stores ({"account_number":"******1234"}) - what the screen shows before an access code. */
      `SELECT w.id, w.method_code, w.is_default, w.created_date, w.updated_date, w.display_data
         FROM dtm_customer_withdraw_methods w WHERE w.userid = :id ORDER BY w.is_default DESC, w.id ASC LIMIT 20`,
      { id },
    );
  },

  /** Writes only the named flag columns (already whitelisted by the caller). */
  async updateFlags(id, fields) {
    const sets = Object.keys(fields).map((k) => `\`${k}\` = :${k}`);
    const [, meta] = await sequelize.query(`UPDATE dtm_user SET ${sets.join(", ")} WHERE id = :id`, { replacements: { ...fields, id } });
    return meta && typeof meta.affectedRows === "number" ? meta.affectedRows : 1;
  },
};

module.exports = { queries, SORTS, buildWhere, customerRollIds, forgetRolls, utc };
