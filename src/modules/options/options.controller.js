// The list pickers - the controller. The search itself is the coupon pickers' own
// (coupons.helper options): first name, ID, or an email or surname fragment or a mobile number through the
// sign-in service for customers; name, suburb, postcode or number for spaces.
const response = require("../../helpers/response.helper");
const coupons = require("../coupons/coupons.helper");

/* Lists, exports and pickers stay masked even after the access code, as in myAdmin (owner, 26 Nov 2026). */
const MASKED = false;

// GET /customers
const customers = async (req, res) => response.list(res, "Customers", "customer_options", await coupons.options("customers", req.validQuery, MASKED));

// GET /spaces
const spaces = async (req, res) => response.list(res, "Spaces", "space_options", await coupons.options("spaces", req.validQuery, MASKED));

const hosts = async (req, res) => response.list(res, "Hosts", "host_options", await coupons.options("hosts", req.validQuery, MASKED));

module.exports = { customers, spaces, hosts };
