const { pageOf } = require("../pages/pages.registry");
const { isBuilderAddress } = require("./builder.address");

/**
 * Limits publication and bin changes to custom pages with their own public address.
 *
 * @param {string} key - Stored page key.
 * @param {string} slug - Stored or displayed address.
 * @returns {boolean} Whether the page can leave the website.
 */
function removablePage(key, slug) {
  const id = String(key || "").trim().toLowerCase();
  const address = String(slug || "").trim().replace(/^\/+/, "").toLowerCase();
  return Boolean(id && !pageOf(id) && !["home", "homepage", "site_header", "site_footer"].includes(id) &&
    address && !["home", "homepage", "index"].includes(address) && isBuilderAddress(address));
}

module.exports = { removablePage };
