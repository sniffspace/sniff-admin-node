const assert = require("node:assert/strict");
const test = require("node:test");
const seo = require("../src/modules/pages/pages.seo");
const base = { token:"none", fields:{title:"Community gardens",description:"Find a local garden",og_title:"Share this garden",og_description:"",og_image:"",canonical:"/gardens",twitter_title:"",twitter_description:""} };

test("SEO limits match the visitor's metadata table", () => {
  for (const [key,max] of Object.entries(seo.limits)) {
    const sample = key === "canonical" || key === "og_image" ? "https://example.test/" : "";
    for (const n of [max-1,max,max+1]) {
      const value = sample+"a".repeat(n-sample.length);
      const result=seo.body.validate({...base, fields:{...base.fields,[key]:value}});
      assert.equal(Boolean(result.error),n>max,key+" "+n);
    }
  }
});
test("the page SEO panel rejects markup, unexpected columns and unsafe addresses", () => {
  for(const extra of [{title:"<h1>"},{canonical:"//unrelated.test"},{og_image:"javascript:alert(1)"},{page_type:"filter_template"}]){
    assert.ok(seo.body.validate({...base,fields:{...base.fields,...extra}}).error);
  }
});

test("a page keeps its existing site-relative sharing picture when other wording is edited", () => {
  for (const og_image of ["/pictures/sharing.webp","pages/social/card.webp"]) {
    assert.ifError(seo.body.validate({...base,fields:{...base.fields, og_image}}).error);
  }
});
