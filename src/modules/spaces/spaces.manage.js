// Switching a space on/off and deleting it - the app's own rules
// (sniff-node space.helper updateSpaceStatusHelper / deleteSpaceHelper), done by
// an admin instead of the host:
//
//  - the same per-space lock the app takes ("space-lifecycle:<id>"), so an admin
//    and the host can never change one space at the same moment;
//  - a space with an upcoming booking cannot be switched off or deleted;
//  - the visible-space counts (per state, per activity) are recounted afterwards,
//    the first switch-on of a calendared space stamps live_date, a delete
//    recounts the host's spaces_count (mirrored to Laravel) and removes the
//    host's own photos from S3;
//  - every change is written to the space's own log (dtm_space_logs, actor
//    "system") and to the site log (dtm_log).
//
// The admin sends nothing (owner rule): no "space active/inactive/deleted"
// email to the host and no "space is live" email to the admins. Switching a
// space on also stamps the three space-alert flags, so the space-alert cron
// never sends an alert about it because of an admin action.
const { isoOrNull } = require("../../helpers/db-date.helper");
const { sequelize } = require("../../bootstrap/database");
const { withNamedLock } = require("../../helpers/lock.helper");
const { siteNow, utcNow } = require("../../helpers/clock.helper");
const log = require("../../helpers/log.helper");
const laravel = require("../../services/laravel.service");
const s3 = require("../../services/s3.service");

const ok = (message, type, data) => ({ status: "1", code: 200, type, message, data });
const fail = (code, type, message, data = null) => ({ status: "0", code, type, message, data });

const BUSY = "This space is being changed right now, by the host or another admin. Try again in a moment.";
const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

/* Columns that are noise in a before/after view (the app's HIDDEN_DIFF_FIELDS). */
const HIDDEN = new Set(["id", "createddate", "created_date", "updated_date", "updated_by", "location"]);

/* The full row as plain values, without the binary location (kept as lat/lng). */
const loadSpace = async (id, transaction) => {
  const [rows] = await sequelize.query(
    `SELECT s.*, ST_Y(s.location) AS location_lat, ST_X(s.location) AS location_lng
     FROM dtm_spaces s WHERE s.id = :id ${transaction ? "FOR UPDATE" : ""}`,
    { replacements: { id }, transaction },
  );
  const row = rows[0];
  if (!row) return null;
  delete row.location;
  for (const [k, v] of Object.entries(row)) if (Buffer.isBuffer(v)) delete row[k];
  return row;
};

const upcomingBookings = async (spaceId, transaction) => {
  const [[row]] = await sequelize.query(
    `SELECT COUNT(*) AS n FROM dtm_booking b
     WHERE b.space_id = :spaceId AND TRIM(COALESCE(b.booking_status, '')) = '1' AND COALESCE(b.is_deleted, 0) = 0`,
    { replacements: { spaceId }, transaction },
  );
  return Number(row.n || 0);
};

const snapshot = (row) => Object.fromEntries(Object.entries(row).filter(([k]) => !HIDDEN.has(k)).map(([k, v]) => [k, v instanceof Date ? isoOrNull(v) : v]));

/** One dtm_space_logs row in the app's shape; actor "system" = an admin. */
const writeSpaceLog = async ({ spaceId, admin, action, summary, changes, transaction, requestId }) => {
  await sequelize.query(
    `INSERT INTO dtm_space_logs (space_id, user_id, actor_role, action, summary, changes, metadata, createdAt)
     VALUES (:spaceId, :userId, 'system', :action, :summary, :changes, :metadata, :createdAt)`,
    {
      replacements: {
        spaceId,
        userId: admin.id,
        action,
        summary: String(summary).slice(0, 500),
        changes: changes === null ? null : JSON.stringify(changes),
        metadata: JSON.stringify({ by: "admin", admin_id: admin.id, admin_name: log.displayName(admin.user) || null, ...(requestId ? { request_id: requestId } : {}) }),
        createdAt: utcNow(),
      },
      transaction,
    },
  );
};

/* ---------- counts the public site reads (the app's syncStateSpaceCounts / syncActivitySpaceCounts) ---------- */

const ids = (value) => {
  if (value === null || value === undefined || value === "") return [];
  let list = value;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      list = Array.isArray(parsed) ? parsed : String(value).split(",");
    } catch {
      list = String(value).split(",");
    }
  }
  return [...new Set((Array.isArray(list) ? list : []).map((x) => Number(x)).filter((n) => Number.isInteger(n) && n > 0))];
};

const syncStateCounts = async (state) => {
  const st = String(state || "").trim().toUpperCase();
  if (!st) return;
  const [[row]] = await sequelize.query("SELECT COUNT(*) AS n FROM dtm_spaces WHERE isactive = 1 AND isdraft = 0 AND UPPER(TRIM(state)) = :st", { replacements: { st } });
  const total = Number(row.n || 0);
  const [existing] = await sequelize.query("SELECT id, state, total_space FROM dtm_state_space WHERE UPPER(TRIM(state)) = :st ORDER BY id LIMIT 1", { replacements: { st } });
  if (existing[0]) {
    if (existing[0].state !== st || Number(existing[0].total_space || 0) !== total) {
      await sequelize.query("UPDATE dtm_state_space SET state = :st, total_space = :total WHERE id = :id", { replacements: { st, total, id: existing[0].id } });
    }
  } else if (total > 0) {
    await sequelize.query("INSERT INTO dtm_state_space (state, total_space, url) VALUES (:st, :total, NULL)", { replacements: { st, total } });
  }
};

/* Recounts the activity rows that already exist; a brand-new activity's row (with its icon) is the app's to create. */
const syncActivityCounts = async (activityIds) => {
  const wanted = ids(activityIds);
  if (!wanted.length) return;
  const [visible] = await sequelize.query("SELECT activities FROM dtm_spaces WHERE isactive = 1 AND isdraft = 0");
  const totals = new Map(wanted.map((id) => [id, 0]));
  for (const s of visible) for (const id of ids(s.activities)) if (totals.has(id)) totals.set(id, totals.get(id) + 1);
  const [existing] = await sequelize.query("SELECT id, total_space FROM dtm_activity_space WHERE id IN (:wanted)", { replacements: { wanted } });
  for (const row of existing) {
    const total = totals.get(Number(row.id)) || 0;
    if (Number(row.total_space || 0) !== total) await sequelize.query("UPDATE dtm_activity_space SET total_space = :total WHERE id = :id", { replacements: { total, id: row.id } });
  }
};

/* Best effort: the change is already saved, so a count or stamp that fails is reported, never undone. */
const bestEffort = async (label, work, warnings) => {
  try {
    return await work();
  } catch (error) {
    console.error(`[spaces] ${label} failed after the change was saved: ${error.message}`);
    warnings.push(label);
    return null;
  }
};

/** live_date the first time a space is switched on, not a draft, and has a calendar (the app's markSpaceLiveIfReady, without its admin email). */
const stampLiveDate = async (spaceId) => {
  const [res] = await sequelize.query(
    `UPDATE dtm_spaces s SET s.live_date = :now
     WHERE s.id = :spaceId AND s.live_date IS NULL AND s.isactive = 1 AND s.isdraft = 0
       AND EXISTS (SELECT 1 FROM dtm_calender c WHERE c.space_id = s.id)`,
    { replacements: { spaceId, now: siteNow() } },
  );
  return Number((res && res.affectedRows) || 0) === 1;
};

/* ---------- switch on / off ---------- */

const setActive = async (id, active, actor) =>
  withNamedLock(`space-lifecycle:${id}`, BUSY, async () => {
    const t = await sequelize.transaction();
    let before;
    let after;
    try {
      before = await loadSpace(id, t);
      if (!before || before.is_deleted) {
        await t.rollback();
        return fail(404, "not_found", "That space does not exist.");
      }
      if (Number(before.isactive) === (active ? 1 : 0)) {
        await t.rollback();
        return ok(active ? "This space is already switched on." : "This space is already switched off.", "space_status", { changed: false, isactive: active ? 1 : 0 });
      }
      if (!active) {
        const upcoming = await upcomingBookings(id, t);
        if (upcoming > 0) {
          await t.rollback();
          return fail(
            409,
            "has_upcoming_bookings",
            `This space has ${upcoming} upcoming booking${upcoming === 1 ? "" : "s"}, so it can't be switched off. Wait until ${upcoming === 1 ? "it is" : "they are"} completed or cancelled.`,
            { upcoming },
          );
        }
      }
      await sequelize.query(
        `UPDATE dtm_spaces SET isactive = :isactive, updated_date = :now, updated_by = :adminId
         ${active ? ", is_alert_send = '1', is_alert_sms_send = '1', is_alert_push_send = '1'" : ""}
         WHERE id = :id`,
        { replacements: { isactive: active ? 1 : 0, now: siteNow(), adminId: actor.id, id }, transaction: t },
      );
      after = await loadSpace(id, t);
      await writeSpaceLog({
        spaceId: id,
        admin: actor,
        action: active ? "ACTIVATE" : "DEACTIVATE",
        summary: `${active ? "Switched on" : "Switched off"} by an admin: "${before.name || "Space"}"`,
        changes: [{ old: snapshot(before), new: snapshot(after) }],
        transaction: t,
      });
      await t.commit();
    } catch (error) {
      await t.rollback().catch(() => {});
      throw error;
    }

    const warnings = [];
    await bestEffort("visible-space counts", async () => {
      await syncActivityCounts(before.activities);
      await syncStateCounts(before.state);
    }, warnings);
    const wentLive = active ? await bestEffort("live date", () => stampLiveDate(id), warnings) : false;
    await log.writeActivity({
      user: actor.user,
      logType: active ? "Space Activated" : "Space Deactivated", // the old site's own SPACE_ACTIVATE / SPACE_DEACTIVATE words
      jobId: before.space_id ? Number(before.space_id) : null,
      spaceName: before.name,
      description: `${active ? "Switched on" : "Switched off"} space ${before.space_id || id} (${before.name || "no name"}) by an admin`,
      oldData: { isactive: before.isactive },
      newData: { isactive: active ? 1 : 0 },
    });

    const message = active
      ? Number(before.isdraft) === 1
        ? "Space switched on. It is still a draft, so guests can't find it until the host publishes it."
        : "Space switched on."
      : "Space switched off. Guests can no longer find or book it.";
    return ok(message, "space_status", { changed: true, isactive: active ? 1 : 0, went_live: Boolean(wentLive), warnings });
  });

/* ---------- delete ---------- */

/** What a delete would do - shown in the confirmation before anything changes. */
const deletionPreview = async (id) => {
  const s = await loadSpace(id);
  if (!s || s.is_deleted) return fail(404, "not_found", "That space does not exist.");
  const [[counts]] = await sequelize.query(
    `SELECT SUM(TRIM(COALESCE(booking_status, '')) = '1' AND COALESCE(is_deleted, 0) = 0) AS upcoming,
            SUM(TRIM(COALESCE(booking_status, '')) IN ('3', '4')) AS past
     FROM dtm_booking WHERE space_id = :id`,
    { replacements: { id } },
  );
  const photos = s3.collectUrls([s.photourls, s.photothumb, s.photourls_aws, s.photothumb_aws]).length;
  return ok("Delete check", "space_deletion", {
    id: Number(s.id),
    space_no: s.space_id ? Number(s.space_id) : null,
    name: s.name || "",
    upcoming_bookings: Number(counts.upcoming || 0),
    past_bookings: Number(counts.past || 0),
    photos,
    can_delete: Number(counts.upcoming || 0) === 0,
  });
};

const deleteSpace = async (id, confirmName, actor) =>
  withNamedLock(`space-lifecycle:${id}`, BUSY, async () => {
    const t = await sequelize.transaction();
    let before;
    try {
      before = await loadSpace(id, t);
      if (!before || before.is_deleted) {
        await t.rollback();
        return fail(404, "not_found", "That space does not exist.");
      }
      /* The admin's rule for anything permanent: the word DELETE, typed. */
      if (String(confirmName).trim() !== "DELETE") {
        await t.rollback();
        return fail(400, "confirm_mismatch", "Type DELETE to confirm.");
      }
      const upcoming = await upcomingBookings(id, t);
      if (upcoming > 0) {
        await t.rollback();
        return fail(409, "has_upcoming_bookings", `This space has ${upcoming} upcoming booking${upcoming === 1 ? "" : "s"}, so it can't be deleted. Cancel or complete ${upcoming === 1 ? "it" : "them"} first.`, {
          upcoming,
        });
      }
      await sequelize.query("DELETE FROM dtm_spaces WHERE id = :id", { replacements: { id }, transaction: t });
      await writeSpaceLog({
        spaceId: id,
        admin: actor,
        action: "DELETE",
        summary: `Deleted by an admin: "${before.name || "Space"}"`,
        changes: { old: snapshot(before) },
        transaction: t,
      });
      await t.commit();
    } catch (error) {
      await t.rollback().catch(() => {});
      throw error;
    }

    const warnings = [];
    const hostId = Number(before.userid || 0);
    await bestEffort("host's space count", async () => {
      if (!hostId) return;
      const [[c]] = await sequelize.query("SELECT COUNT(*) AS n FROM dtm_spaces WHERE userid = :hostId", { replacements: { hostId } });
      await sequelize.query("UPDATE dtm_user SET spaces_count = :n WHERE id = :hostId", { replacements: { n: Number(c.n), hostId } });
      const mirror = await laravel.updateUserStatus(hostId, { spaces_count: Number(c.n) });
      if (!mirror.ok) throw new Error(`Laravel did not confirm spaces_count (${mirror.reason})`);
    }, warnings);
    await bestEffort("visible-space counts", async () => {
      await syncActivityCounts(before.activities);
      await syncStateCounts(before.state);
    }, warnings);
    const photos = hostId
      ? await s3.deletePhotos([before.photourls, before.photothumb, before.photourls_aws, before.photothumb_aws], `${hostId}/space`)
      : { removed: [], skipped: "no_host" };
    if (photos.error) warnings.push("photos");
    await log.writeActivity({
      user: actor.user,
      logType: "Space Deleted", // the old site's SPACE_DELETE
      jobId: before.space_id ? Number(before.space_id) : null,
      spaceName: before.name,
      description: `Deleted space ${before.space_id || id} (${before.name || "no name"}) by an admin`,
      oldData: { id: Number(before.id), space_id: before.space_id, name: before.name, userid: before.userid },
      newData: { photos_removed: photos.removed.length },
    });
    return ok("Space deleted.", "space_deleted", { id, photos_removed: photos.removed.length, photos_note: photos.skipped || photos.error || null, warnings });
  });

module.exports = { setActive, deleteSpace, deletionPreview, syncStateCounts, syncActivityCounts, stampLiveDate, writeSpaceLog, loadSpace, upcomingBookings, DAYS };
