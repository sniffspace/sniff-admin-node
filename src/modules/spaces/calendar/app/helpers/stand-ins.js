// The admin's versions of the app helpers the copied calendar code calls for its
// side effects. Same names and arguments; different on purpose where an admin is
// not the host:
//  - logs name the ADMIN (actor "system" + admin id/name), never the host;
//  - the "space is live" moment stamps live_date but sends NO email (admin sends nothing);
//  - spaces_count recount + Laravel mirror, as the app does.
const actor = require("../../calendar.actor");
const log = require("../../../../../helpers/log.helper");
const laravel = require("../../../../../services/laravel.service");
const manage = require("../../../spaces.manage");
const { sequelize } = require("../bootstrap/database");

const who = () => actor.current() || { id: 0, user: null };

/* ./activityLog.helper */
const logSpaceActivity = async ({ spaceId, action, before, after, transaction } = {}) => {
  const a = who();
  const created = !before || !Object.keys(before).length;
  await manage.writeSpaceLog({
    spaceId,
    admin: a,
    action: String(action || "CALENDAR_UPDATE").toUpperCase(),
    summary: created ? "Calendar created by an admin" : "Calendar changed by an admin",
    changes: created ? { new: after } : [{ old: before, new: after }],
    transaction,
  });
};

/* ./log.helper */
const LOG_TYPE = Object.freeze({ SPACE_CALENDER_UPDATE: "Space Calendar Updated" });
const saveSpaceLog = async ({ log_type, job_id, space_name, save_old_data, save_new_data } = {}) => {
  const a = who();
  await log.writeActivity({
    user: a.user,
    logType: log_type,
    description: `Admin ${log.displayName(a.user) || a.id} updated the calendar for ${space_name}`,
    oldData: save_old_data ?? null,
    newData: save_new_data ?? null,
    jobId: job_id || null,
    spaceName: space_name,
  });
};

/* ./userCounters.helper */
const recountSpacesCount = async (userId) => {
  const id = Number(userId || 0);
  if (!id) return;
  try {
    const [[c]] = await sequelize.query("SELECT COUNT(*) AS n FROM dtm_spaces WHERE userid = :id", { replacements: { id } });
    await sequelize.query("UPDATE dtm_user SET spaces_count = :n WHERE id = :id", { replacements: { n: Number(c.n), id } });
    await laravel.updateUserStatus(id, { spaces_count: Number(c.n) });
  } catch (error) {
    console.error(`[calendar] spaces_count recount failed for user ${id}: ${error.message}`);
  }
};

/* ../services/spaceLiveDate.service - the stamp only, no admin email */
const markSpaceLiveIfReady = async (spaceId) => {
  try {
    return { marked: await manage.stampLiveDate(spaceId) };
  } catch (error) {
    return { marked: false, reason: "error", error: error.message };
  }
};

module.exports = { logSpaceActivity, LOG_TYPE, saveSpaceLog, recountSpacesCount, markSpaceLiveIfReady };
