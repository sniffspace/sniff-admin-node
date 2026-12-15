// Page manager (owner, 2026-12-08): the app content pages an admin may change here. The owner's
// list includes shared wording for functional screens. The incident form and its confirmation use one source.
//
// `file` is the page's own file under sniff-node/src/data (the admin reads it through sniff-node's
// /api/page-source/<key>, never from disk); `key` is the screen key sniff-node serves it under;
// `path` is its address on the website.
const PAGES = Object.freeze(
  [
    ["about", "page/about-us.json", "About Us", "Content pages", "/about-us"],
    ["our_pack", "page/our-pack.json", "Our Pack", "Content pages", "/our-pack"],
    ["why_sniffspace", "page/why-sniffspace.json", "Why Sniffspace", "Content pages", "/why-sniffspace"],
    ["how_it_works", "page/how-it-works.json", "How It Works", "Content pages", "/how-it-works"],
    ["benefits", "page/benefits.json", "Benefits", "Content pages", "/benefits"],
    ["things_to_consider", "page/things-to-consider.json", "Things to Consider", "Content pages", "/things-to-consider"],
    ["trust_safety", "page/trust-and-safety.json", "Trust and Safety", "Content pages", "/trust-and-safety"],
    ["spacesize", "page/space-size.json", "Space Size", "Content pages", "/spacesize"],
    ["brochure", "page/brochure.json", "Brochure", "Content pages", "/brochure"],
    ["media", "page/media.json", "News Room", "Content pages", "/news-room"],
    ["terms_of_service", "page/terms-of-service.json", "Terms of Service", "Support and legal", "/terms-of-service"],
    ["privacy_policy", "page/privacy-and-cookie-policy.json", "Privacy and Cookie Policy", "Support and legal", "/privacy-and-cookie-policy"],
    ["booking_cancellation_policy", "page/cancellation-policy.json", "Cancellation and Credit Policy", "Support and legal", "/cancellation-and-credit-policy"],
    ["covid_19_policy", "page/covid-19-policy.json", "COVID-19 Policy", "Support and legal", "/covid-19-policy"],
    ["online_gift_cards_terms", "page/online-gift-cards-terms.json", "Online Gift Cards Terms", "Support and legal", "/online-gift-cards"],
    ["public_liability_insurance_policy", "page/public-liability-insurance-policy.json", "Insurance Information", "Support and legal", "/insurance-information"],
    ["contact_customer_service", "page/contact-customer-service.json", "Contact Customer Service", "Support and legal", "/contact-customer-service"],
    // Owner, 8 Dec 2026: the Host and Guest Acknowledgement are two pages. The Dog Waiver shows the Guest
    // Acknowledgement's text and the old combined page's tabs show both (sniff-node fills them in), so
    // neither is edited here: change the words in these two pages.
    ["guest_acknowledgement", "page/guest-acknowledgement.json", "Guest Acknowledgement", "Support and legal", "/guest-acknowledgement"],
    ["host_acknowledgement", "page/host-acknowledgement.json", "Host Acknowledgement", "Support and legal", "/host-acknowledgement"],
    ["delete_data", "page/delete-data.json", "Delete Data", "Support and legal", "/delete-data"],
    ["security_updates", "page/security-updates.json", "Security Updates", "Support and legal", "/security-updates"],
    ["home", "page/home.json", "Home", "Site pages", "/"],
    ["become_host", "page/become-a-host.json", "Become a Host", "Site pages", "/host-a-space"],
    ["sitemap", "page/sitemap.json", "Sitemap", "Site pages", "/sitemap"],
    ["subscription_success", "page/subscription-success.json", "Subscription confirmation", "Site pages", "/subscription-success"],
    ["not_found", "page/not-found.json", "Page not found", "Site pages", "/not-found"],
    ["find_space", "page/find-a-space.json", "Find a Space", "Site pages", "/find-a-space"],
    ["space_details", "page/space-details.json", "Space details", "Site pages", "/space-details"],
    ["egift_card", "page/e-gift-card.json", "Buy an eGift Card", "Site pages", "/buy-an-e-giftcard"],
    ["gift_card_view", "page/gift-card-view.json", "View a gift card", "Site pages", "/gift-card"],
    ["guest_injury_incident_report", "page/guest-injury-incident-report.json", "Guest Injury Incident Report and confirmation", "Site pages", "/guest-injury-incident-report"],
    ["promotional", "myaccount/promotional.json", "Promotional registration", "Site pages", "/promotional"],
  ].map(([key, file, name, group, path]) => Object.freeze({ key, file, name, group, path }))
);

const BY_KEY = new Map(PAGES.map((page) => [page.key, page]));

/**
 * One page of the list by its screen key.
 *
 * @param {string} key - The screen key, e.g. "about".
 * @returns {{key: string, file: string, name: string, group: string, path: string}|null} The page, or null.
 */
const pageOf = (key) => BY_KEY.get(String(key)) || null;

module.exports = { PAGES, pageOf };
