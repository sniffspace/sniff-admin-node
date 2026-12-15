// Page manager - which keys of a page file an admin may change, what each is called in the editor,
// and the limits that go with them. A key added to a page file later stays untouched until it is
// added here. Shared by the single fields (pages.content.js) and the lists (pages.lists.js).

/* The words an admin may change, by key, with the label the editor shows. */
const TEXT_LABELS = Object.freeze({
  title: "Title",
  primary_cta: "Banner button",
  hosting_works: "Hosting steps heading",
  successful_hosts: "Host stories heading",
  happy_place: "Host benefits heading",
  yard: "Yard checklist heading",
  seeking: "Space types heading",
  choose_host: "Sharing options heading",
  trust_safety: "Safety heading",
  faq: "Questions heading",
  eyebrow: "Introduction above the heading",
  cta: "Button wording",
  cta_label: "Closing button",
  mobile_body: "Body on phones",
  mobile_text: "Text on phones",
  mobile_subtitle: "Subtitle on phones",
  read_more_label: "Read more link",
  search_title: "Banner heading (computers)",
  mobile_search_title: "Banner heading (phones)",
  search_subtitle: "Banner description",
  background_image_alt: "Banner picture description",
  desktop_placeholder: "Search hint (computers)",
  mobile_placeholder: "Search hint (phones)",
  link_text: "Link wording",
  label: "Label",
  mobile_label: "Label on phones",
  subtitle: "Subtitle",
  detail: "Detail",
  mobile_title: "Title on phones",
  kicker: "Line above the title",
  description: "Description",
  // The top banner of nine pages draws this before any other description (see SHADOWED_BY).
  locked_description: "Description",
  desktop_description: "Description on computers",
  body: "Text",
  body_highlight: "Highlighted words",
  text: "Text",
  outro: "Closing words",
  home_label: "Home link",
  account_label: "My Account link",
  current_label: "This page's name",
  image_alt: "Picture description (read aloud to people who cannot see it)",
  name: "Name",
  role: "Role",
  link_label: "Link words",
  final_title: "Last step title",
  final_description: "Last step description",
  file_type_label: "File type words",
  file_type: "File type",
  file_size: "File size",
  file_size_label: "File size words",
  button_label: "Button words",
  modal_title: "Pop-up title",
  name_label: "Name box label",
  name_placeholder: "Name box hint",
  email_label: "Email box label",
  email_placeholder: "Email box hint",
  state_label: "State box label",
  state_placeholder: "State box hint",
  required_message: "Message when a box is empty",
  email_error_message: "Message when the email is not valid",
  name_required_message: "Message when the name is missing",
  email_required_message: "Message when the email is missing",
  download_pending_label: "Words while downloading",
  host_label: "Host heading",
  guest_label: "Guest heading",
});
/* The pictures, by key. */
const PICTURE_LABELS = Object.freeze({
  icon_url: "Icon",
  image: "Picture",
  desktop_background_image: "Background picture (computers)",
  mobile_background_image: "Background picture (phones)",
  web_background_image: "Background picture (wide web screens)",
  final_image: "Last step picture",
  video_placeholder_image: "Video preview picture",
});
/* Keys the app never draws when the first key stands beside them: the top banner shows
   `locked_description` on every screen size and ignores the others, so offering them would give the
   admin a box whose changes never reach the app (BUG, 8 Dec 2026). */
const SHADOWED_BY = Object.freeze({ locked_description: Object.freeze(["description", "desktop_description", "mobile_description"]) });
/* Words of the page itself (not of a section), by key. */
const PAGE_LABELS = Object.freeze({ mobile_header_title: "Title in the phone's top bar", code_label: "Error code", primary_action: "Main button", secondary_action: "Second button", title: "Page title", description: "Description", help_intro: "Help introduction" });
/* Link addresses, by key. */
const LINK_LABELS = Object.freeze({ link_url: "Link address" });
const MAX_LINK = 500;
/* Section kinds whose pictures the phone app sizes from the picture itself; a new picture would
   need its size built into the app, so these stay as they are. */
const SIZED_BY_PICTURE = new Set(["instruction_steps_section"]);
const LOCKED_PICTURE = "This picture can't be changed without an app release: the phone app sizes it from a list built into the app.";
/* A picture uploaded through the Page manager: pages/<page>-<12 hex>.webp in the app's pictures folder. */
const UPLOADED_PICTURE = /^pages\/[a-z0-9][a-z0-9-]{0,80}-[0-9a-f]{12}\.webp$/;
const MAX_TEXT = 5000;
const MIN_LIMIT = 80;
/* Long text, written as HTML. */
const HTML_KEYS = new Set(["body", "description", "desktop_description", "outro", "final_description", "text"]);
/* The limit of an HTML field, formatting included: the longest shipped paragraph is 655 characters. */
const RICH_MAX = 20000;
/** The limit of a field: twice the words it ships with, at least 80 and at most 5,000 characters. */
const limitOf = (shipped) => Math.min(MAX_TEXT, Math.max(MIN_LIMIT, shipped.length * 2));

module.exports = { TEXT_LABELS, SHADOWED_BY, PAGE_LABELS, PICTURE_LABELS, LINK_LABELS, MAX_LINK, SIZED_BY_PICTURE, LOCKED_PICTURE, UPLOADED_PICTURE, HTML_KEYS, RICH_MAX, limitOf };
