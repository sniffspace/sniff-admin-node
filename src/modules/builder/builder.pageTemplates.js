// The 13 ready-made page templates of design 7.6: whole starting pages, copied into a page and then edited.
// They use only blocks the visitor app draws. The four header and footer templates are not here: the app
// draws those two parts from the menus, not from blocks.
const { section, node, heading, paragraph } = require("./builder.layoutNodes");

const button = (id, label, href) => node(id, "button", { label, href, variant: "primary" });
/** A page's opening: its only level 1 heading and a short introduction. */
const opening = (title, text) => section("opening", "Page title", [heading("page_title", title, 1), paragraph("page_intro", text)]);
/** An opening over a cover picture, with a button. */
const hero = (title, text, label, href) => ({
  ...section("hero", "Hero banner", [heading("page_title", title, 1), paragraph("page_intro", text), button("hero_button", label, href)]),
  props: { background_picture: "about-myth.webp" },
});
const card = (id, title, text) => node(id, "box", null, [heading(id + "_title", title, 3), paragraph(id + "_text", text)]);
const cards = (id, title, items) =>
  section(id, title, [heading(id + "_title", title), node(id + "_grid", "grid", { columns: 3 }, items.map(([name, text], i) => card(`${id}_${i + 1}`, name, text)))]);
const pictureRow = (id, title, text, src, alt, side) =>
  node(id, "columns", { count: 2, image_position: side }, [
    node(id + "_picture", "picture", { src, alt }),
    node(id + "_copy", "box", null, [heading(id + "_title", title), paragraph(id + "_text", text)]),
  ]);
/** Questions that open one at a time; each label has its own answer. */
const questions = (id, title, items) =>
  section(id, title, [
    heading(id + "_title", title),
    node(id + "_list", "accordion", { labels: items.map(([question]) => question) }, items.map(([, answer], i) => paragraph(`${id}_answer_${i + 1}`, answer))),
  ]);
const callToAction = (title, text, label, href) =>
  section("next_step", "Call to action", [heading("next_title", title), paragraph("next_text", text), button("next_button", label, href)]);
const live = (id, source, title) => section(id, title, [node(id + "_feed", "home_feed", { source, title, show_title: true })]);

const template = (key, name, description, sections) => ({ key, name, description, category: "Page templates", sections });

const pageTemplates = [
  template("page_blank", "Blank page", "One empty section, ready for your first block", [section("first_section", "New section", [])]),
  template("page_content", "Content page", "A page title and formatted text", [
    opening("Page title", "Introduce this page in one or two sentences."),
    section("content", "Content", [
      node("content_text", "rich_text", { html: "<h2>First topic</h2><p>Add your text here.</p><h2>Second topic</h2><p>Add your text here.</p>" }),
    ]),
  ]),
  template("page_legal", "Legal page", "A title, the date it was last updated, a contents list and numbered parts", [
    opening("Policy title", "Last updated: add the date."),
    section("contents", "Contents", [
      heading("contents_title", "Contents"),
      node("contents_list", "list", { ordered: true, items: [{ text: "About this policy" }, { text: "Your responsibilities" }, { text: "Contact us" }] }),
    ]),
    section("document", "Document", [
      node("document_text", "rich_text", {
        html: "<h2>1. About this policy</h2><p>Say who this policy applies to and when it starts.</p><h2>2. Your responsibilities</h2><p>Add your text here.</p><h2>3. Contact us</h2><p>Say how people can ask a question about this policy.</p>",
      }),
    ]),
  ]),
  template("page_landing", "Landing page", "A banner, cards, picture rows, quotes and a call to action", [
    hero("Make time for adventure", "Say what this page offers and who it is for.", "Find a space", "/find-a-space"),
    cards("reasons", "Why choose Sniffspace", [
      ["First reason", "Describe this benefit."],
      ["Second reason", "Describe this benefit."],
      ["Third reason", "Describe this benefit."],
    ]),
    section("story", "Image and text rows", [
      pictureRow("story_one", "A place to explore", "Tell visitors more about the first point.", "about-myth.webp", "A dog exploring a Sniffspace", "left"),
      pictureRow("story_two", "Time together", "Tell visitors more about the second point.", "about-fact.webp", "Time outside with a dog", "right"),
    ]),
    section("quotes", "Testimonials", [
      heading("quotes_title", "What people say"),
      node("quotes_grid", "grid", { columns: 2 }, [
        node("quote_one", "quote", { text: "Add a guest's own words here.", name: "Guest name", role: "Guest" }),
        node("quote_two", "quote", { text: "Add a host's own words here.", name: "Host name", role: "Host" }),
      ]),
    ]),
    callToAction("Ready to start?", "Tell visitors what they can do next.", "Find a space", "/find-a-space"),
  ]),
  template("page_steps", "Step-by-step page", "A banner, numbered steps, questions and a call to action", [
    hero("How it works", "Say what visitors will be able to do after reading this page.", "Find a space", "/find-a-space"),
    section("steps", "Steps", [
      heading("steps_title", "Follow these steps"),
      node("steps_list", "list", { ordered: true, items: [{ text: "Describe the first step." }, { text: "Describe the second step." }, { text: "Describe the third step." }] }),
    ]),
    questions("questions", "Questions and answers", [
      ["Add your first question", "Add the answer here."],
      ["Add your second question", "Add the answer here."],
    ]),
    callToAction("Ready to start?", "Tell visitors what they can do next.", "Find a space", "/find-a-space"),
  ]),
  template("page_questions", "Questions page", "Questions and answers in groups", [
    opening("Questions and answers", "Say which questions this page answers."),
    questions("guests", "For guests", [
      ["Add a question guests ask", "Add the answer here."],
      ["Add another question", "Add the answer here."],
    ]),
    questions("hosts", "For hosts", [
      ["Add a question hosts ask", "Add the answer here."],
      ["Add another question", "Add the answer here."],
    ]),
  ]),
  template("page_contact", "Contact page", "How to get in touch, with a button to customer service", [
    opening("Contact us", "Say when people can expect an answer."),
    section("ways", "Ways to contact us", [
      heading("ways_title", "Ways to contact us"),
      paragraph("ways_text", "Add your opening hours and contact details here."),
      button("ways_button", "Contact customer service", "/contact-customer-service"),
    ]),
  ]),
  template("page_news", "News page", "A title and the latest articles from the blog", [
    opening("News", "Introduce the news on this page."),
    section("articles", "News list", [node("article_list", "news_list", { title: "Latest articles", show_title: true, limit: 12 })]),
  ]),
  template("page_article", "Article page", "A title, the date, a picture and formatted text", [
    opening("Article title", "Add the date and the writer's name."),
    section("article", "Article", [
      node("article_picture", "picture", { src: "about-fact.webp", alt: "Time outside with a dog" }),
      node("article_text", "rich_text", { html: "<p>Open with the most important point.</p><h2>First heading</h2><p>Add your text here.</p>" }),
    ]),
  ]),
  template("page_location", "Location page", "A banner with a place name, the latest spaces and questions", [
    hero("Private dog parks in your suburb", "Change the place name, then describe the area.", "Find a space", "/find-a-space"),
    live("spaces", "Latest spaces", "Latest spaces"),
    questions("questions", "Questions and answers", [
      ["Add a question about this area", "Add the answer here."],
      ["Add another question", "Add the answer here."],
    ]),
  ]),
  template("page_download", "Download page", "A title and a button that opens the file", [
    opening("Download our brochure", "Say what is in the file and who it is for."),
    section("download", "File download", [
      heading("download_title", "Get the file"),
      paragraph("download_text", "Add the kind of file and its size, for example PDF, 2 MB."),
      button("download_button", "Open the brochure", "/brochure"),
    ]),
  ]),
  template("page_thank_you", "Thank-you page", "A short message and a button", [
    section("message", "Message", [
      heading("page_title", "Thank you", 1),
      paragraph("page_intro", "Say what happens next."),
      button("message_button", "Find a space", "/find-a-space"),
    ]),
  ]),
  template("page_home", "Home page", "The homepage layout, with its live sections", [
    hero("Find a private dog park near you", "Introduce Sniffspace in one or two sentences.", "Find a space", "/find-a-space"),
    live("latest", "Latest spaces", "Latest spaces"),
    live("activities", "Activities", "Activities"),
    live("statistics", "Statistics", "Sniffspace in numbers"),
    live("locations", "Locations", "Explore by location"),
    live("testimonials", "Testimonials", "What people say"),
    live("faqs", "FAQs", "Questions and answers"),
  ]),
];

module.exports = { pageTemplates };
