// First path segments owned by Expo routes, public files and the website's other services.
// Keep this inventory in step with the app when adding a named route.
const RESERVED = new Set(`
about-us account-list add-dogs-booking add-space adddog admin all-reviews api app-bootstrap
apple-touch-icon assets benefits blog book-now booking-confirmation booking-conformation
booking-detail booking-thank-you brochure brochurefront builder-preview buy-an-e-giftcard calender
cancellation-and-credit-policy cancellation-policy cgi-bin changeemail complete-profile contact
contact-customer-service covid-19-policy create-account create-dog create-new-space
create-space-alert delete-account delete-account-verification delete-data discount discounts
dls-melbourne-register dog-booking-list dog-waiver edit-dog edit-space edit-space-alert editdogform
egift-card enable-biometric error-404 find-a-space find-space gift-card guest-acknowledgement
guest-booking-detail guest-injury-incident-report guest-injury-incident-report-thank-you
guest-transaction-list guest-transactions home host-a-space host-acknowledgement
host-and-guest-acknowledgement host-booking-detail host-transactions how-it-works icon-192 icon-512
inbox index insurance-information invitationlist invoice-list invoices listdog llms login
manage-dog-profiles manage-space-calendar manage-spaces media messages modal my-account my-activity
my-financial my-reviews myadmin mydogprofile new-messages news-room notification-settings
online-gift-cards our-pack past-bookings payment payment-methods personal-details phpmyadmin
print-guestbooking-details print-hostbooking-details privacy-and-cookie-policy profile profile-view
promotional public-liability-insurance-policy receipt register remove-account review
reviews-about-me-as-a-guest reviews-about-me-as-a-host robots security-settings security-updates
select-payment-method signup site sitemap sitemap-filters sitemap-locations sitemap-pages
sitemap-spaces sniffspace space-alerts space-detail space-details space-list space-reviews spacesize
static subscription-success support support-form templates terms-of-service things-to-consider
transaction-list transactions trust-and-safety two-factor-authentication unsubscribe
upcoming-bookings update-email-address verify-email verifyemail view-invites view-messages
view-past-bookings view-receipt view-upcoming-bookings viewdog viewreceipt waiver wallet
why-choose-us why-sniffspace wishlist withdraw-methods wp-admin wp-content wp-includes
`.trim().split(/\s+/));

/**
 * Checks whether the visitor app can open this new page without taking over an existing route.
 *
 * @param {string} slug - A path without a leading slash.
 * @returns {boolean} True for an available namespace and a valid address of at most 100 characters.
 */
function isBuilderAddress(slug) {
  return typeof slug === "string" && slug.length <= 100 && /^[a-z0-9]+(?:-[a-z0-9]+)*(?:\/[a-z0-9]+(?:-[a-z0-9]+)*)*$/.test(slug) && !RESERVED.has(slug.split("/")[0]);
}

/**
 * Whether the visitor app or another service of the site owns this first part of an address.
 *
 * @param {string} segment - The first part, without slashes.
 * @returns {boolean} True for a named screen or service.
 */
const isAppRoute = (segment) => RESERVED.has(segment);

const ADDRESS_LOCK = "builder_redirects";
const REDIRECT_AT = "SELECT id, deleted_date FROM dtm_page_redirect WHERE from_path = :from";
module.exports = { isBuilderAddress, isAppRoute, ADDRESS_LOCK, REDIRECT_AT };
