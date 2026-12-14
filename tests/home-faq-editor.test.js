const assert=require("node:assert/strict");
const test=require("node:test");
const faq=require("../src/modules/pages/pages.faq");
test("the home FAQ form requires a question, answer, status and revision",()=>{
 const base={question:"Where is the gate?",answer:"At the entrance.",enabled:true,token:"a".repeat(64)};
 assert.ok(!faq.body.validate(base).error);
 for(const changes of [{question:"a".repeat(256)},{answer:""},{answer:"<script>"},{enabled:"unexpected"},{token:"unknown"}])assert.ok(faq.body.validate({...base,...changes}).error);
});
