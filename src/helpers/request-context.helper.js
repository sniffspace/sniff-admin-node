// The signed-in admin of the request being served, for code deep inside a request that needs it
// without every caller passing it on. Today that is only the identity reads (identity.service),
// which must use THIS session's access-code token - never another admin's. Set once, by
// requireAdmin; outside a signed-in request there is none.
const { AsyncLocalStorage } = require("node:async_hooks");

const store = new AsyncLocalStorage();

/** Runs fn with this admin session as the current one (requireAdmin). */
const run = (context, fn) => store.run(Object.freeze({ adminId: Number(context.adminId), authId: Number(context.authId) }), fn);

/** The current request's { adminId, authId }, or null outside a signed-in request. */
const current = () => store.getStore() || null;

module.exports = { run, current };
