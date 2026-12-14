"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const { inventory } = require("../src/modules/pages/pages.content");

test("the home banner offers its displayed desktop and phone wording and pictures", () => {
  const data = { search_title: "Find a garden", mobile_search_title: "Find a garden", search_subtitle: "Room to play", desktop_background_image: "assets/images/bg1.png", mobile_background_image: "assets/images/mobile.png", desktop_background_url: "", mobile_background_url: "", background_image_alt: "A garden" };
  const banner = inventory({ screen: "home", sections: [{ id: "banner_section", type: "hero_search", enabled: true, data }] }).sections[0];
  const fields = new Map(banner.fields.map(field => [field.path.split("/").pop(),field]));
  for (const key of ["search_title","mobile_search_title","search_subtitle","background_image_alt"]) assert.equal(fields.get(key)?.kind,"text",key);
  for (const key of ["desktop_background_image","mobile_background_image"]) assert.equal(fields.get(key)?.kind,"picture",key);
});
