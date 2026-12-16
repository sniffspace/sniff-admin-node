// Every permission the admin knows, and how each one maps onto myAdmin's OWN
// action rows (dtm_module_action, matched by module_key + action - ids differ
// between databases). Owner rule 2026-10-24: no database change, so the new
// admin adds no rows of its own; a role's rights live in dtm_rolls +
// dtm_roll_action exactly as myAdmin keeps them, and an edit in either admin
// is the same edit.
//
// How a role holds a permission:
//   access_type 'all'      -> every permission
//   access_type 'selected' -> a permission whose mapped actions include at least one granted row
//   access_type 'exclude'  -> every permission except those whose mapped actions are listed
// A permission with NO myAdmin action (features the old admin never had) is
// held only by 'all' and 'exclude' roles - never by a 'selected' role, so a
// narrow role can never gain a brand-new power by accident.
//
// The react-admin copy (src/data/permissions.ts) lists the same keys.
const ACTIONS = Object.freeze({
  "dashboard.view": [["mod_admin", "dashboard"], ["mod_admin", "getchartdata"]],

  "customers.view": [["mod_user", "customer_list"], ["mod_user", "customer_view"]],
  "customers.create": [["mod_user", "customer_add"], ["mod_user", "customer_add_form"]],
  "customers.edit": [
    ["mod_user", "customer_edit"],
    ["mod_user", "customer_edit_form"],
    ["mod_user", "change_user_status"],
    ["mod_user", "change_email_status"],
    ["mod_user", "change_mobile_status"],
    ["mod_user", "change_id_status"],
    ["mod_user", "verify_all"],
  ],
  "customers.delete": [["mod_user", "customer_delete"]],
  "customers.identity": [["mod_user", "admin_access_code"], ["mod_user", "admin_access_profile"], ["mod_user", "view_userinfo"]],
  "customers.bank": [["mod_user", "bankdetails"], ["mod_user", "admin_bankaccess_code"], ["mod_user", "view_userbankinfo"]],
  "customers.sessions": [],
  "customers.impersonate": [],
  "customers.export": [["mod_user", "export_user"], ["mod_user", "export_participate"]],

  "spaces.view": [["mod_adminspace", "space_list"], ["mod_adminspace", "space_view"]],
  "spaces.edit": [
    ["mod_adminspace", "space_add"],
    ["mod_adminspace", "space_add_form"],
    ["mod_adminspace", "space_edit"],
    ["mod_adminspace", "space_edit_form"],
    ["mod_adminspace", "space_status"],
  ],
  "spaces.delete": [["mod_adminspace", "space_delete"]],
  "spaces.calendar": [["mod_adminspace", "display_calender"], ["mod_adminspace", "update_calender"]],
  "spaces.export": [["mod_adminspace", "export_space"]],

  "dogs.view": [["mod_admindog", "dog_list"], ["mod_admindog", "dog_view"]],
  "dogs.edit": [
    ["mod_admindog", "dog_add"],
    ["mod_admindog", "dog_add_form"],
    ["mod_admindog", "dog_edit"],
    ["mod_admindog", "dog_edit_form"],
    ["mod_admindog", "change_dog_status"],
  ],
  "dogs.delete": [["mod_admindog", "dog_delete"]],
  "dogs.export": [["mod_admindog", "export_dogs"]],

  "bookings.view": [
    ["mod_adminbooking", "booking_list"],
    ["mod_adminbooking", "booking_view"],
    ["mod_adminbooking", "booking_calendar"],
    ["mod_adminbooking", "booking_calendar_data"],
    ["mod_adminbooking", "guest_booking_list"],
  ],
  "bookings.create": [],
  "bookings.edit": [["mod_adminbooking", "booking_status"]],
  "bookings.cancel": [["mod_adminbooking", "booking_cancel"]],
  "bookings.refund": [],
  "bookings.delete": [["mod_adminbooking", "booking_delete"]],
  "bookings.export": [],

  "finance.view": [
    ["mod_admintransaction", "transaction"],
    ["mod_admintransaction", "view_detail"],
    ["mod_admintransaction", "viewdetails"],
    ["mod_admintransaction", "host_transaction"],
    ["mod_admintransaction", "dog_transaction"],
    ["mod_admintransaction", "dog_view_detail"],
    ["mod_admintransaction", "liability_transaction"],
    ["mod_admintransaction", "transaction_completed"],
  ],
  "finance.payout": [["mod_admintransaction", "mark_paid"], ["mod_admintransaction", "mark_all_paid"]],
  "finance.adjust": [],
  "finance.invoice": [["mod_admintransaction", "generate_invoice"], ["mod_admintransaction", "send_invoice_email"]],
  "finance.export": [["mod_admintransaction", "export_transaction"]],

  "discounts.view": [["mod_admincoupon", "discount_list"], ["mod_admincoupon", "giftcard_list"], ["mod_admindiscount", "discount_list"]],
  "discounts.edit": [
    ["mod_admincoupon", "discount_edit"],
    ["mod_admincoupon", "change_status"],
    ["mod_admincoupon", "delete_discount"],
    ["mod_admindiscount", "discount_edit"],
    ["mod_admindiscount", "change_status"],
    ["mod_admindiscount", "delete_discount"],
  ],
  "gift_cards.delete": [],
  /* Media = myAdmin's newsroom module (owner, 30 Nov 2026). */
  "media.view": [["mod_newsroom", "newsroom_list"]],
  "media.edit": [["mod_newsroom", "newsroom_edit"], ["mod_newsroom", "change_status"], ["mod_newsroom", "delete_newsroom"]],
  /* Page manager (owner, 8 Dec 2026): the app's content pages. myAdmin has no such module, so only
     full-access roles hold these until a role is given them here. */
  "pages.view": [],
  "pages.edit": [],
  /* Page builder (owner, 9 Dec 2026; decision D8: administrators only, at first). myAdmin has no such
     module, so only full-access roles hold these. Reading, changing a draft and publishing are separate. */
  "builder.view": [],
  "builder.edit": [],
  "builder.publish": [],

  "alerts.view": [["mod_spacealert", "admin_alert_list"]],
  "alerts.edit": [],
  "incidents.list": [["mod_admininjuryreport","report_list"]],
  "incidents.view": [["mod_admininjuryreport","report_view"]],
  "incidents.edit": [["mod_admininjuryreport","change_status"]],
  "incidents.export": [["mod_admininjuryreport","export_reports"]],
  "reviews.view": [],
  "reviews.edit": [],

  "chat.view": [["mod_newchat", "inbox"], ["mod_newchat", "new_messages"]],
  "chat.edit": [],
  "chat.delete": [],
  "chat.export": [],
  "comms.view": [],
  "comms.resend": [],

  "logs.view": [["mod_adminspace", "space_log"]],
  "settings.view": [["mod_config", "site_config"]],
  "settings.edit": [["mod_config", "site_config"]],
  "lookups.view": [],
  "lookups.edit": [],
  "admins.view": [["mod_user", "user_list"]],
  "admins.edit": [["mod_user", "user_edit"], ["mod_user", "user_add"], ["mod_user", "change_status"]],
  "roles.edit": [["mod_user", "access_list"], ["mod_user", "set_modules"]],
});

const PERMISSIONS = Object.freeze(Object.keys(ACTIONS));
const PERMISSION_SET = new Set(PERMISSIONS);
const pairKey = (moduleKey, action) => `${moduleKey}/${action}`;

/** Every module_key/action pair the new admin manages (the rows a role save may rewrite). */
const MANAGED_PAIRS = Object.freeze([...new Set(PERMISSIONS.flatMap((p) => ACTIONS[p].map(([m, a]) => pairKey(m, a))))]);
const isMapped = (permission) => ACTIONS[permission].length > 0;

/**
 * @param {{access_type: string}} role
 * @param {Array<{module_key: string, action: string}>} grantedActions  the role's dtm_roll_action rows, joined to dtm_module_action
 */
const permissionsForRole = (role, grantedActions = []) => {
  const granted = new Set(grantedActions.map((a) => pairKey(a.module_key, a.action)));
  const listed = (permission) => ACTIONS[permission].some(([m, a]) => granted.has(pairKey(m, a)));
  switch (role && role.access_type) {
    case "all":
      return [...PERMISSIONS];
    case "selected":
      return PERMISSIONS.filter((p) => isMapped(p) && listed(p));
    case "exclude":
      return PERMISSIONS.filter((p) => !isMapped(p) || !listed(p));
    default:
      return [];
  }
};

module.exports = { ACTIONS, PERMISSIONS, PERMISSION_SET, MANAGED_PAIRS, pairKey, isMapped, permissionsForRole };
