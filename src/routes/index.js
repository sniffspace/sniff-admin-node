// Everything under /api. Each module mounts its own router here:
//   router.use("/spaces", require("../modules/spaces/spaces.routes"));
// Sign-in is the only public module; every other module puts requireAdmin +
// requirePermission on its own routes.
const express = require("express");
const response = require("../helpers/response.helper");

const router = express.Router();

router.get("/", (req, res) => response.success(res, "SniffSpace admin API", "ok", { name: "sniff-admin-node" }));

router.use("/time-conversions", require("../modules/time-conversions/time-conversions.routes"));
router.use("/auth", require("../modules/auth/auth.routes"));

const access = require("../modules/access/access.routes");
router.use("/roles", access.roles);
router.use("/admins", access.admins);
router.use("/site-config", require("../modules/site-config/site-config.routes"));
router.use("/column-visibility", require("../modules/columns/columns.routes"));

/* The access code that unlocks a customer's real details (the old admin's own gate). */
router.use("/identity-access", require("../modules/identity/identity.routes"));

/* The searchable pickers behind the list filters (customers, spaces) - any list reader. */
router.use("/options", require("../modules/options/options.routes"));
/* The signed-in admin's own profile (old myAdmin's "update profile"). */
router.use("/profile", require("../modules/profile/profile.routes"));

router.use("/dashboard", require("../modules/dashboard/dashboard.routes"));
router.use("/customers", require("../modules/customers/customers.routes"));
router.use("/dogs", require("../modules/dogs/dogs.routes"));
router.use("/spaces", require("../modules/spaces/spaces.routes"));
router.use("/incident-reports", require("../modules/incidents/incidents.routes"));
router.use("/reviews", require("../modules/reviews/reviews.routes"));
router.use("/gift-cards", require("../modules/gift-cards/gift-cards.routes"));
router.use("/coupons", require("../modules/coupons/coupons.routes"));
router.use("/space-alerts", require("../modules/space-alerts/space-alerts.routes"));
router.use("/media", require("../modules/media/media.routes"));
router.use("/pages", require("../modules/pages/pages.routes"));
router.use("/builder", require("../modules/builder/builder.routes"));
router.use("/chat", require("../modules/chat/chat.routes"));
/* Live's own site log (dtm_log), read-only: the table is never changed, so the screen reads it only through its three indexes. */
router.use("/logs", require("../modules/logs/logs.routes"));
const bookings = require("../modules/bookings/bookings.routes");
router.use("/bookings", bookings);
const finance = require("../modules/finance/finance.routes");
router.use("/payouts", finance.payoutsRouter);
router.use("/transactions/provider-bookings", require("../modules/finance/provider-bookings.routes"));
router.use("/transactions", finance.transactionsRouter);
/* SniffBank (guest wallets, the banking explorer, admin credit / transfer) is switched off for now - owner,
   26 Nov 2026: "sniffbank wala ... remove krdo as off now". Its code stays in modules/finance; this one line
   brings it back:  router.use("/sniffbank", finance.sniffbankRouter); */

module.exports = router;
