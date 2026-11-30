// Writes to the site's logs. Best effort by rule: a log row that cannot be
// written is reported in the server log and NEVER fails the action that
// already happened (a sign-in must not fail because a log insert did).
//
// No real email, password, code or token ever goes into a row: names and
// emails come from dtm_user, which holds the masked values.
const models = require("../models");
const { siteNow } = require("./clock.helper");

const ADMIN_USER_TYPE = "Admin";

const displayName = (user) => [user && user.firstname, user && user.lastname].map((v) => String(v || "").trim()).filter(Boolean).join(" ");

/** One dtm_log row in live's own shape (see LOG::save_log). */
const writeActivity = async ({ user, logType, description, newData = null, oldData = null, changes = null, device = null, jobId = null, spaceName = null }) => {
  try {
    const name = displayName(user).slice(0, 255) || `User ${user && user.id}`;
    await models.ActivityLog.create({
      user_id: user ? user.id : 0,
      user_name: name,
      user_type: ADMIN_USER_TYPE,
      log_type: logType,
      user: name.slice(0, 50),
      description,
      save_new_data: newData === null ? null : JSON.stringify(newData),
      save_old_data: oldData === null ? null : JSON.stringify(oldData),
      changes_in_column: changes === null ? null : JSON.stringify(changes),
      json_format: newData !== null || oldData !== null ? "1" : "0",
      created_date: siteNow(),
      device,
      /* The old site files space entries under the space NUMBER and name (LOG::$job_id / $space_name). */
      ...(jobId ? { job_id: jobId } : {}),
      ...(spaceName ? { space_name: String(spaceName).slice(0, 300) } : {}),
    });
    return true;
  } catch (error) {
    console.error(`[log] dtm_log row not written (${logType}): ${error && error.message}`);
    return false;
  }
};

/** One dtm_login_logs row (UTC, as the app writes it). */
const writeLogin = async ({ userId, action, method, summary, ip, userAgent, metadata = null }) => {
  try {
    await models.LoginLog.create({
      user_id: userId,
      action,
      login_method: method,
      summary: String(summary).slice(0, 500),
      ip_address: ip ? String(ip).slice(0, 64) : null,
      device_uid: null,
      device_name: "Admin panel",
      platform: "web",
      user_agent: userAgent ? String(userAgent).slice(0, 500) : null,
      metadata,
      createdAt: new Date(),
    });
    return true;
  } catch (error) {
    console.error(`[log] dtm_login_logs row not written (${action}): ${error && error.message}`);
    return false;
  }
};

module.exports = { writeActivity, writeLogin, displayName, ADMIN_USER_TYPE };
