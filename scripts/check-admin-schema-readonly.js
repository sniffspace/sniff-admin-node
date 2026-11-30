// Read-only check of columns used by the new admin's marketing and space forms.
// It does not read customer rows, write data, or print environment values.
require('dotenv').config({ path: require('node:path').join(__dirname, '..', '.env') });
const { sequelize } = require('../src/bootstrap/database');

const required = {
  dtm_spaces: [
    'id', 'userid', 'name', 'shortdesc', 'longdesc', 'address', 'flatNumber', 'streetNumber',
    'streetName', 'streetType', 'country', 'addresstype', 'suburb', 'state', 'postcode',
    'latitude', 'longitude', 'location', 'spacesize', 'spacesizeunit', 'fencing',
    'fencingtype', 'fencingheight', 'escape_proof', 'dog_size', 'activities', 'amenities',
    'thingstoconsider', 'space_rules', 'propertyotherpets', 'propertyotherpetsvisibility',
    'propertyotherpetsdetails', 'propertypeople', 'propertypeoplevisibility',
    'propertypeopledetails', 'suranimals', 'suranimalsdetails', 'surpeople',
    'surpeopledetails', 'contactlessentry', 'accessinstructions', 'booking_instruction',
    'hourrate', 'additional_price', 'maxdogs', 'timeperbooking', 'gap_between_bookings',
    'advance_booking_hours', 'host_notification', 'isdraft', 'isactive', 'acknowledge',
    'acceptWaiver', 'verified_sniff', 'no_of_dogs_allowed', 'is_feature', 'is_alert_send',
    'is_alert_sms_send', 'is_alert_push_send', 'sunday', 'monday', 'tuesday', 'wednesday',
    'thursday', 'friday', 'saturday', 'createddate', 'updated_date', 'created_by',
    'updated_by', 'photourls', 'photothumb', 'photourls_aws', 'photothumb_aws',
  ],
  dtm_space_logs: ['space_id', 'user_id', 'actor_role', 'action', 'summary', 'changes', 'metadata', 'createdAt'],
  dtm_space_alert: ['id', 'user_id', 'alert_name', 'alert_postcode', 'postcode_distance', 'address', 'suburb', 'state', 'latitude', 'longitude', 'created_date', 'updated_date', 'updated_by'],
  dtm_discount: ['id', 'rule_type', 'discount_liability', 'coupon', 'allUser', 'allSpace', 'coupen_type', 'discount', 'start_date', 'end_date', 'no_of_coupen_use', 'no_of_coupen_use_user', 'created', 'status', 'created_by'],
  dtm_discount_users: ['coupen_id', 'user_id'],
  dtm_discount_space: ['coupen_id', 'space_id'],
  dtm_gift_card: ['id', 'coupen_code', 'price', 'used_balance', 'from_first_name', 'from_last_name', 'from_email', 'from_number', 'to_first_name', 'to_last_name', 'to_email', 'occasion', 'message', 'transaction_id', 'payment_type', 'created', 'expire_date', 'scheduled_date', 'sent_at'],
  dtm_gift_history: ['id', 'gift_id'],
  dtm_chat_master: ['id', 'dog_owner_id', 'space_owner_id', 'booking_id', 'status', 'on_date', 'off_date', 'last_chat_date', 'space_id', 'archive'],
  dtm_chat_records: ['id', 'chat_id', 'chat_user_id', 'chat_content_type', 'chat_text', 'chat_reply_text', 'chat_datetime', 'reply_id', 'read_status', 'msg_to'],
};

(async () => {
  try {
    const [[db]] = await sequelize.query('SELECT DATABASE() AS name');
    if (!db?.name || db.name !== process.env.DB_NAME) throw new Error('Configured database selection does not match the active connection.');
    const [rows] = await sequelize.query(
      'SELECT TABLE_NAME, COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (:tables)',
      { replacements: { tables: Object.keys(required) } },
    );
    const byTable = new Map();
    for (const row of rows) {
      const columns = byTable.get(row.TABLE_NAME) || new Set();
      columns.add(row.COLUMN_NAME);
      byTable.set(row.TABLE_NAME, columns);
    }
    let missing = 0;
    for (const [table, columns] of Object.entries(required)) {
      const absent = columns.filter((column) => !byTable.get(table)?.has(column));
      if (absent.length) { missing += absent.length; console.error(`${table}: missing ${absent.join(', ')}`); }
      else console.log(`${table}: ${columns.length} required columns present`);
    }
    if (missing) process.exitCode = 1;
    else console.log('Read-only admin schema check passed.');
  } catch (error) {
    console.error(`Read-only admin schema check failed: ${error.message}`);
    process.exitCode = 1;
  } finally {
    await sequelize.close();
  }
})();
