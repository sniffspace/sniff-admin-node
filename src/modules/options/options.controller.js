// The list pickers - the controller. The search itself is the coupon pickers' own
// (coupons.helper options): first name, ID, or an email or surname fragment or a mobile number through the
// sign-in service for customers; name, suburb, postcode or number for spaces.
const response = require("../../helpers/response.helper");
const coupons = require("../coupons/coupons.helper");

/* Owner, 4 Dec 2026: after the access code a picker shows real details too, until the window ends (this replaces
   the 26 Nov rule that kept pickers masked). */
const identityAccess = require("../../services/identity-access.service");
/** True while this signed-in session may see real details (its access code window is open). */
const revealed = (req) => identityAccess.isRevealed(req.adminAuthId);

// GET /customers
const customers = async (req, res) => response.list(res, "Customers", "customer_options", await coupons.options("customers", req.validQuery, revealed(req)));

// GET /spaces
const spaces = async (req, res) => response.list(res, "Spaces", "space_options", await coupons.options("spaces", req.validQuery));

const hosts = async (req, res) => response.list(res, "Hosts", "host_options", await coupons.options("hosts", req.validQuery, revealed(req)));

module.exports = { customers, spaces, hosts };
