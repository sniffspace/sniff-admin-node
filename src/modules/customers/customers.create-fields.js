/**
 * Maps a validated Complete Profile to the customer-only columns of the main user row.
 * The provisioning service owns identity masks, roles, timestamps and verification.
 *
 * @param {object} input - Checked form data supplied by the customer controller.
 * @returns {object} Profile fields allowed in the new customer record.
 */
function customerColumns(input) {
  const business = input.user_type === "1";
  return {
    state: input.state,
    account_type: input.account_type,
    user_type: input.user_type,
    abn: business ? input.abn : "",
    business_name: business ? input.business_name || "" : "",
    newsletter_subscribe: input.is_newsletter === 1 ? 1 : 0,
  };
}

module.exports = { customerColumns };
