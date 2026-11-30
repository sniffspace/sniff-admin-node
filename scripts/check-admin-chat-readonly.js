// SELECT-only smoke check for pair grouping and message paging. Prints counts, never chat content or identity data.
require('dotenv').config({ path: require('node:path').join(__dirname, '..', '.env') });
const { sequelize } = require('../src/bootstrap/database');
const chat = require('../src/modules/chat/chat.helper');

(async () => {
  try {
    const [[db]] = await sequelize.query('SELECT DATABASE() AS name');
    if (!db?.name || db.name !== process.env.DB_NAME) throw new Error('Configured database does not match the active connection.');
    const [actions] = await sequelize.query("SELECT module_key, action FROM dtm_module_action WHERE module_key = 'mod_newchat' ORDER BY action");
    console.log(`Existing chat actions: ${actions.map((row) => row.action).join(', ') || 'none'}.`);
    const list = await chat.list({}, { page: 1, perPage: 10, limit: 10, offset: 0, sort: 'last_activity', order: 'desc' }, false);
    if (list.rows.length) {
      const filtered = await chat.list({ guest_id: list.rows[0].guest.id }, { page: 1, perPage: 10, limit: 10, offset: 0, sort: 'last_activity', order: 'desc' }, false);
      if (!filtered.rows.some((row) => row.id === list.rows[0].id)) throw new Error('Guest filter did not retain the selected conversation.');
      const one = await chat.one(list.rows[0].id, false);
      const messages = await chat.messages(list.rows[0].id, { page: 1, perPage: 25 });
      if (one.status !== '1' || messages.status !== '1') throw new Error('Conversation detail or messages failed.');
      console.log(`Chat read-only check passed: ${list.total} conversations; sampled ${one.data.masters.length} linked rows and ${messages.data.total} messages.`);
    } else console.log('Chat read-only check passed: no conversations in the configured database.');
  } catch (error) {
    console.error(`Chat read-only check failed: ${error.message}`);
    process.exitCode = 1;
  } finally { await sequelize.close(); }
})();
