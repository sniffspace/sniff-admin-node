// Who is saving a calendar right now. The copied app code (calendar/app/) calls its
// log functions with the HOST's id (it was written for the host); the stand-ins
// read the admin from here, so every log row names the admin, never the host.
const { AsyncLocalStorage } = require("async_hooks");

const store = new AsyncLocalStorage();

/** Runs `work` as `actor` (an admin: { id, user }). */
const runAs = (actor, work) => store.run({ actor }, work);
const current = () => (store.getStore() || {}).actor || null;

module.exports = { runAs, current };
