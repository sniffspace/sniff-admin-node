const assert=require("node:assert/strict");
const test=require("node:test");
const faq=require("../src/modules/pages/pages.faq");
test("the home FAQ form requires a question, answer, status and revision",()=>{
 const base={question:"Where is the gate?",answer:"At the entrance.",enabled:true,token:"a".repeat(64)};
 assert.ok(!faq.body.validate(base).error);
 for(const changes of [{question:"a".repeat(256)},{answer:""},{answer:"<script>"},{enabled:"unexpected"},{token:"unknown"}])assert.ok(faq.body.validate({...base,...changes}).error);
});

// Owner, 23 Dec 2026: a refused field is told in plain words, never in the validation library's own wording.
test("a refused FAQ field is explained in plain words",()=>{
 const base={question:"Question?",answer:"Answer",enabled:true,token:"a".repeat(64)};
 const said=(changes)=>faq.body.validate({...base,...changes}).error.details[0].message;
 assert.equal(said({question:""}),"Please enter the question.");
 assert.equal(said({question:"   "}),"Please enter the question.");
 assert.equal(said({question:undefined}),"Please enter the question.");
 assert.equal(said({question:7}),"Please enter the question.");
 assert.equal(said({answer:""}),"Please enter the answer.");
 assert.equal(said({question:"a".repeat(256)}),"The question cannot be longer than 255 characters.");
 assert.equal(said({answer:"a".repeat(10001)}),"The answer cannot be longer than 10,000 characters.");
 assert.equal(said({answer:"Use <b>bold</b>"}),"Enter the answer without angle brackets.");
 assert.equal(faq.body.validate({...base,question:"a".repeat(255),answer:"a".repeat(10000)}).error,undefined);
});
