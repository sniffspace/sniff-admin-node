/** Creates a named section for the template library. */
const section = (id, label, blocks) => ({ id, type: "section", v: 1, advanced: { label }, blocks });
const node = (id, type, props, blocks) => ({
  id,
  type,
  v: 1,
  ...(props ? { props } : {}),
  ...(blocks ? { blocks } : {}),
});
const copy = (id, title, text) =>
  node(id, "box", null, [
    node(id + "_title", "heading", { text: title, level: 2 }),
    node(id + "_text", "rich_text", { html: "<p>" + text + "</p>" }),
  ]);
const storyRow = (id, title, body, src, position) => ({
  ...node(id, "columns", { count: 2, image_position: position }, [
    node(id + "_picture", "picture", { src, alt: "A dog exploring a Sniffspace" }),
    copy(id + "_copy", title, body),
  ]),
  advanced: { label: title },
});
const first = (position) =>
  storyRow("first_row", "A place to explore", "Tell visitors about this space.", "about-myth.webp", position);
const second = () =>
  storyRow("second_row", "Time together", "Add details about this experience.", "about-fact.webp", "auto");

const heading = (id, text) => node(id, "heading", { text, level: 2 });
const paragraph = (id, text) => node(id, "rich_text", { html: "<p>" + text + "</p>" });
const action = (id, label) => node(id, "button", { label, href: "/about-us", variant: "primary" });
const template = (key, name, description, blocks) => ({
  key,
  name,
  description,
  sections: [section(key, name, blocks)],
});
const pictures = [
  { src: "about-myth.webp", alt: "A dog discovering a new space" },
  { src: "about-fact.webp", alt: "Time outside with a dog" },
];
const catalogue = [
  {
    key: "image_text",
    name: "Image and text",
    description: "One row or an alternating story",
    sections: [section("image_text", "Image and text", [first("left")])],
    variants: [
      { key: "single", name: "Single row", sections: [section("image_text", "Image and text", [first("left")])] },
      {
        key: "alternating",
        name: "Alternating rows",
        sections: [section("image_text", "Image and text", [first("auto"), second()])],
      },
    ],
  },
  {
    key: "cards",
    name: "Responsive card grid",
    description: "A row of cards that wraps to fit",
    sections: [
      section("cards", "Cards", [
        node("card_grid", "grid", { columns: 3 }, [
          copy("first", "Explore", "Introduce the first option."),
          copy("second", "Discover", "Introduce the second option."),
          copy("third", "Visit", "Introduce the third option."),
        ]),
      ]),
    ],
  },
  {
    key: "intro",
    name: "Page introduction",
    description: "A heading and opening paragraph",
    sections: [
      section("intro", "Introduction", [
        node("title", "heading", { text: "Explore Sniffspace", level: 1 }),
        node("intro_text", "rich_text", { html: "<p>Introduce this page to your visitors.</p>" }),
      ]),
    ],
  },
  template("hero", "Hero banner", "Cover picture, headline and action", [
    {
      ...copy("hero_copy", "Make time for adventure", "Introduce your page and give visitors a next step."),
      blocks: [
        heading("hero_title", "Make time for adventure"),
        paragraph("hero_body", "Introduce this page to your visitors."),
        action("hero_link", "Explore more"),
      ],
    },
  ]),
  template("gallery", "Picture gallery", "A responsive collection of pictures", [
    heading("gallery_title", "Take a look around"),
    node("gallery_pictures", "gallery", { items: pictures }),
  ]),
  template("picture_slider", "Picture slider", "Swipe through pictures one at a time", [
    node(
      "picture_slides",
      "carousel",
      { auto_play: false },
      pictures.map((p, i) => node("slide_picture_" + i, "picture", p)),
    ),
  ]),
  template("story_slider", "Story slider", "Pictures, headings and text in each slide", [
    node("story_slides", "carousel", { auto_play: false }, [first("left"), second()]),
  ]),
  template("card_slider", "Card slider", "Swipe through individual cards", [
    node("card_slides", "carousel", { auto_play: false }, [
      copy("card_one", "Explore", "Introduce this card."),
      copy("card_two", "Discover", "Introduce another card."),
    ]),
  ]),
  template("steps", "Step-by-step guide", "A sequence of numbered instructions", [
    heading("steps_title", "How it works"),
    node("steps_list", "list", {
      ordered: true,
      items: [{ text: "Choose your space." }, { text: "Plan your visit." }, { text: "Enjoy your time together." }],
    }),
  ]),
  template("quote", "Featured quote", "A quote with attribution", [
    node("quote_body", "quote", { text: "Add a quotation here.", name: "Speaker name", role: "Guest" }),
  ]),
  template("call_to_action", "Call to action", "A focused message and button", [
    heading("action_title", "Plan your next visit"),
    paragraph("action_intro", "Tell visitors what they can do next."),
    action("action_link", "Learn more"),
  ]),
  template("features", "Feature highlights", "Three benefits with editable titles", [
    node("feature_grid", "grid", { columns: 3 }, [
      copy("benefit_a", "Privacy", "Describe this benefit."),
      copy("benefit_b", "Freedom", "Describe this benefit."),
      copy("benefit_c", "Convenience", "Describe this benefit."),
    ]),
  ]),
  template("comparison", "Comparison table", "A heading and editable comparison rows", [
    heading("comparison_title", "Compare your options"),
    node("options", "table", {
      header: true,
      rows: [
        { cells: ["Feature", "First option", "Second option"] },
        { cells: ["Availability", "Add details", "Add details"] },
      ],
    }),
  ]),
  template("tabs", "Tabbed content", "Related topics in labelled tabs", [
    node("topics", "tabs", { labels: ["Overview", "Details"] }, [
      paragraph("overview", "Introduce the topic."),
      paragraph("details", "Add further details."),
    ]),
  ]),
  template("links", "Quick links", "Useful destinations grouped together", [
    heading("links_title", "Explore more"),
    node("link_about", "link", { text: "About us", href: "/about-us" }),
    node("link_how", "link", { text: "How it works", href: "/how-it-works" }),
  ]),
  template("numbers", "Live numbers", "Site totals drawn from the visitor API", [
    node("number_grid", "grid", { columns: 2 }, [
      node("space_count", "count", { of: "spaces", label: "Spaces" }),
      node("review_count", "count", { of: "reviews", label: "Reviews" }),
    ]),
  ]),
];
catalogue.find((item) => item.key === "hero").sections[0].props = { background_picture: "about-myth.webp" };
const groups = {
  image_text: "Content",
  cards: "Cards",
  intro: "Introductions",
  hero: "Introductions",
  gallery: "Pictures",
  picture_slider: "Sliders",
  story_slider: "Sliders",
  card_slider: "Sliders",
  steps: "Content",
  quote: "Content",
  call_to_action: "Actions",
  features: "Cards",
  comparison: "Data",
  tabs: "Content",
  links: "Actions",
  numbers: "Data",
};
for (const item of catalogue) item.category = groups[item.key];
module.exports = { catalogue };
