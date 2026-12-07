const {test} = require("node:test");
const assert = require("node:assert/strict");
const {sequelize}=require("../src/bootstrap/database");
const {ActivityLog}=require("../src/models");
const {correct}=require("../src/modules/finance/finance.correction");
const validator=require("../src/modules/finance/finance.validator");
const {priceSummary}=require("../src/modules/bookings/bookings.pricesummary");

for (const mode of ["edit","reverse"]) {
  test(mode + " preserves the original and posts against the latest host balance, under the payout lock", async t=>{
    /* BUG-3326: an old-site credit for 1 October, stored as Sydney midnight (14:00 UTC the day before). */
    const source={id:7,userid:3,booking_id:"5008",is_paid:"0",on_visit_day:1,booking_date:new Date("2026-09-30T14:00:00Z"),debit_day:"2026-09-30",type:"c",amount:"10.25",liablities_amount:0,description:"Booking completed"};
    const entries=[];
    const audit=[];
    const locks=[];
    t.mock.method(ActivityLog,"create",async(row,options)=>{assert.ok(options.transaction);audit.push(row);});
    t.mock.method(sequelize,"transaction",async work=>work?work({transaction:"test"}):{commit:async()=>{}});
    t.mock.method(sequelize,"query",async (sql,{replacements:p})=>{
      if(sql.includes("GET_LOCK")){locks.push(p.lockKey);return [[{got:1}]];}
      if(sql.includes("RELEASE_LOCK"))return [[]];
      if(sql.startsWith("SELECT userid") || sql.startsWith("SELECT t.*"))return [[source]];
      if(sql.startsWith("SELECT id FROM"))return [entries.filter(e=>e.description.startsWith("Reversal of transaction #7."))];
      if(sql.startsWith("SELECT l.metadata"))return [[]];
      if(sql.startsWith("SELECT balance"))return [[{balance:"100.00"}]];
      assert.match(sql,/^INSERT INTO dtm_transaction/);
      entries.push({...p,id:entries.length+11});
      return [entries.at(-1).id,1];
    });
    const body={mode,reason:"Duplicate booking credit",...(mode==="edit"?{description:"Corrected booking credit",amount_cents:800}:{})};
    assert.equal(validator.correction.validate(body).error,undefined);
    const actor={id:5,user:{id:5,firstname:"Admin"}};
    source.is_paid="1";assert.equal((await correct(7,body,actor)).code,409);assert.equal(entries.length,0);
    source.is_paid="0";const result=await correct(7,body,actor);
    assert.equal(result.code,200);assert.equal(entries[0].type,"d");assert.equal(entries[0].balance,"89.75");assert.equal(entries[0].date,"2026-10-01");
    if(mode==="edit"){assert.equal(entries[1].type,"c");assert.equal(entries[1].balance,"97.75");}
    assert.equal(source.amount,"10.25");assert.equal(audit.length,1);assert.deepEqual([...new Set(locks)],["wallet:host:3"]);
    assert.equal((await correct(7,body,actor)).code,409);assert.equal(entries.length,mode==="edit"?2:1);
  });
}
test("matches the app's guest payment and host order value for a host-funded coupon, invitation and gift card",()=>{
  const b={total_price:21,service_fee:1,dog_fee:0,sniffspace_fee:3.4,discount_id:4,discount_type:"coupen",discount_liability:"2",discountamout:3,discount_title:"DOGS",checkin_time:"11:00 am",checkout_time:"11:30 am"};
  const dogs=[{dog_name:"Maya",dog_cost:20},{dog_name:"Rex",dog_cost:0}];
  const price=priceSummary(b,dogs);
  assert.deepEqual(price.platform_fees,{commission_percent:20,commission_cents:340,guest_fee_cents:100,total_cents:440});
  assert.equal(priceSummary({...b,sniffspace_fee:4,discount_id:0},dogs).platform_fees.total_cents,500);
  assert.equal(price.total_cents,1800);
  assert.equal(price.host_earnings_cents,1360);assert.equal(price.rows[0].label,"Maya x 30 minutes");assert.equal(price.rows[1].included,true);
  const invite=priceSummary({...b,discount_id:0,ref_id:9},dogs);assert.equal(invite.rows[0].cents,4000);assert.equal(invite.discount.cents,2000);assert.equal(invite.total_cents,2100);
  const gift=priceSummary({...b,discount_type:"giftcard",discount_title:"0123-4567-ABCD"},dogs);
  assert.equal(gift.host_earnings_cents,1660);assert.equal(gift.discount.label,"Gift Card (****-****-****-ABCD)");
});
