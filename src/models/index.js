// Models for EXISTING tables only - the columns this service reads or writes,
// typed exactly as the database holds them (ENUM flags are the strings "0"/"1").
// No model here may be synced; the schema belongs to the owner's reviewed SQL.
const { DataTypes } = require("sequelize");
const { sequelize } = require("../bootstrap/database");

const flag = (values = ["0", "1"]) => DataTypes.ENUM(...values);

const User = sequelize.define(
  "User",
  {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    firstname: DataTypes.STRING(100),
    lastname: DataTypes.STRING(100), // masked on live; the real value lives in Laravel
    email: DataTypes.STRING(191), // masked on live; never an identity
    roll_id: DataTypes.INTEGER,
    active: flag(),
    is_deleted: flag(),
    is_2fa_enable: flag(["1", "0"]),
    emailverification: flag(), // ENUM('0','1') default '0'; myAdmin signs an admin in only on '1'
    last_login_time: DataTypes.STRING, // Sydney wall clock, as PHP and the app write it
  },
  { tableName: "dtm_user" },
);

const Roll = sequelize.define(
  "Roll",
  {
    id: { type: DataTypes.INTEGER, primaryKey: true },
    name: DataTypes.STRING(100),
    access_level: DataTypes.ENUM("all", "front", "admin"),
    access_type: DataTypes.ENUM("all", "selected", "exclude"),
    created_date: DataTypes.STRING, // Sydney wall clock, as PHP writes it
    updated_date: DataTypes.STRING,
  },
  { tableName: "dtm_rolls" },
);

const ModuleAction = sequelize.define(
  "ModuleAction",
  {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    module_key: DataTypes.STRING,
    action: DataTypes.STRING,
  },
  { tableName: "dtm_module_action" },
);

const RollAction = sequelize.define(
  "RollAction",
  {
    roll_id: { type: DataTypes.INTEGER, primaryKey: true },
    action_id: { type: DataTypes.INTEGER, primaryKey: true },
  },
  { tableName: "dtm_roll_action" },
);

// Admin sessions - the same table the old admin's 2FA writes. Rows from this
// service carry `2fa_key = "node-admin:" + sha256(session id)`, which the old
// admin's lookup (it decrypts its own key and compares) can never produce, and
// they never hold a username or password.
const UserAuth = sequelize.define(
  "UserAuth",
  {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    twofa_key: { type: DataTypes.TEXT("long"), field: "2fa_key" },
    user_id: DataTypes.INTEGER,
    username: DataTypes.TEXT("long"),
    password: DataTypes.TEXT("long"),
    islogout: DataTypes.INTEGER,
    login_time: DataTypes.STRING, // Sydney wall clock, as PHP writes it
    logout_time: DataTypes.STRING,
    timezone: DataTypes.STRING(30),
  },
  { tableName: "dtm_user_auth" },
);

// Laravel's admin OTP tables, in the shared database.
const OtpVerify = sequelize.define(
  "OtpVerify",
  {
    id: { type: DataTypes.BIGINT, primaryKey: true, autoIncrement: true },
    email: DataTypes.STRING(50),
    user_id: DataTypes.BIGINT,
    otp: DataTypes.STRING(6),
    expired_at: DataTypes.STRING, // Sydney wall clock, as Laravel writes it
    last_otp_verified: DataTypes.STRING(250),
    session_id: DataTypes.BIGINT,
  },
  { tableName: "otp_verify" },
);

const OtpSession = sequelize.define(
  "OtpSession",
  {
    id: { type: DataTypes.BIGINT, primaryKey: true, autoIncrement: true },
    email: DataTypes.STRING(50),
    attempt: DataTypes.STRING(10),
    expired_at: DataTypes.STRING,
    logs: DataTypes.TEXT("long"),
    status: DataTypes.TINYINT,
  },
  { tableName: "otp_sessions" },
);

const LoginLog = sequelize.define(
  "LoginLog",
  {
    id: { type: DataTypes.BIGINT, primaryKey: true, autoIncrement: true },
    user_id: DataTypes.INTEGER,
    action: DataTypes.ENUM("login", "logout"),
    login_method: DataTypes.STRING(50),
    summary: DataTypes.STRING(500),
    ip_address: DataTypes.STRING(64),
    device_uid: DataTypes.STRING(255),
    device_name: DataTypes.STRING(255),
    platform: DataTypes.STRING(50),
    user_agent: DataTypes.STRING(500),
    metadata: DataTypes.JSON,
    createdAt: DataTypes.DATE, // UTC, as the app writes it
  },
  { tableName: "dtm_login_logs" },
);

// Shared helpers for writes that touch more than one table: everything in one
// transaction or nothing. Exported as an object so tests can run it inline.
const tx = {
  run: (work) => sequelize.transaction((transaction) => work(transaction)),
};

// dtm_rolls.id is AUTO_INCREMENT on live but NOT on staging (schema drift found
// 2026-10-24; the owner's rule is no schema change). So the next id is taken
// inside the caller's transaction under a row lock, which is correct on both:
// on live an explicit id simply moves the auto-increment counter past it.
const sequence = {
  nextRoleId: async (transaction) => {
    const [rows] = await sequelize.query("SELECT COALESCE(MAX(id), 0) + 1 AS next FROM dtm_rolls FOR UPDATE", { transaction });
    return Number(rows[0].next);
  },
};

// The site's activity log (live's own LOG::save_log() table).
const ActivityLog = sequelize.define(
  "ActivityLog",
  {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    user_id: DataTypes.INTEGER,
    user_name: DataTypes.STRING(255),
    user_type: DataTypes.STRING(255),
    log_type: DataTypes.TEXT("long"),
    user: DataTypes.STRING(50),
    description: DataTypes.TEXT("medium"),
    save_new_data: DataTypes.TEXT("long"),
    changes_in_column: DataTypes.TEXT("medium"),
    save_old_data: DataTypes.TEXT("long"),
    json_format: DataTypes.ENUM("0", "1"),
    created_date: DataTypes.STRING, // Sydney wall clock, as PHP writes it
    device: DataTypes.STRING(100),
    job_id: DataTypes.INTEGER, // the space NUMBER on space entries (the old site's LOG::$job_id)
    space_name: DataTypes.STRING(300),
  },
  { tableName: "dtm_log" },
);

const GiftCard = sequelize.define("GiftCard", {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
  coupen_code: DataTypes.STRING(25), price: DataTypes.STRING(15), used_balance: DataTypes.FLOAT,
  from_first_name: DataTypes.STRING(100), from_last_name: DataTypes.STRING(100), from_email: DataTypes.STRING(300), from_number: DataTypes.STRING(50), from_user_id: DataTypes.INTEGER,
  to_first_name: DataTypes.STRING(100), to_last_name: DataTypes.STRING(100), to_email: DataTypes.STRING(300), to_user_id: DataTypes.INTEGER,
  payment_type: DataTypes.INTEGER, transaction_id: DataTypes.STRING(200), created: DataTypes.DATEONLY, expire_date: DataTypes.DATEONLY,
  occasion: DataTypes.STRING(50), message: DataTypes.STRING(500), scheduled_date: DataTypes.DATEONLY, sent_at: DataTypes.DATE,
  reminder_6m_sent_at: DataTypes.DATE, reminder_30d_sent_at: DataTypes.DATE,
}, { tableName: "dtm_gift_card" });

const GiftHistory = sequelize.define("GiftHistory", {
  id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true }, gift_id: DataTypes.INTEGER,
  user_id: DataTypes.INTEGER, description: DataTypes.STRING(300), used_amount: DataTypes.FLOAT,
  created: DataTypes.DATE, coupen_code: DataTypes.STRING(10),
}, { tableName: "dtm_gift_history" });

module.exports = { User, Roll, ModuleAction, RollAction, UserAuth, OtpVerify, OtpSession, LoginLog, ActivityLog, GiftCard, GiftHistory, tx, sequence };
