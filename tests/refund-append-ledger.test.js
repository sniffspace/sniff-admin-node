const {test} = require('node:test');
const assert = require('node:assert/strict');
const refund = require('../src/modules/bookings/bookings.refundbooking');
const {sequelize} = require('../src/bootstrap/database');
const cancellation = require('../src/modules/bookings/bookings.cancel');
const locks = require('../src/helpers/lock.helper');
const log = require('../src/helpers/log.helper');

test('a partial refund appends a new guest row, rejects replay and retains the previous credit', async t => {
  const original = {id: 51, type:'c', amount:'4.00', balance:'9.00'};
  const rows=[original];
  const b={id:3,booking_id:'5003',user_id:9,space_owner_id:6,booking_status:'1',total_price:21,sub_total:21,service_fee:1,paid_from_other:21};
  t.mock.method(cancellation,'loadBooking',async()=>b);
  t.mock.method(cancellation,'childrenOf',async()=>[]);
  t.mock.method(cancellation,'writeBookingActivity',async()=>{});
  t.mock.method(log,'writeActivity',async()=>true);
  t.mock.method(locks,'withNamedLocks',async(keys,msg,work)=>work());
  t.mock.method(sequelize,'transaction',async work=>work({}));
  t.mock.method(sequelize,'query',async(sql,{replacements:r})=>{
    if (/INSERT INTO dtm_dog_transaction/.test(sql)) { rows.push({ id:52,amount:r.amount,balance:r.balance,type:r.type });return [52,1]; }
    if (/FROM dtm_dog_transaction/.test(sql)) return [/ORDER BY .*LIMIT 1/.test(sql)?[rows.at(-1)]:rows];
    if (/SELECT metadata/.test(sql)) return [[]];
    throw Error(sql);
  });
  const request={reason:'Remaining refund',entries:{3:{guest:{amount_cents:1600,direction:'c',description:'Remaining refund for 5003',last_row_id:51}}}};
  assert.equal((await refund.refundBooking(3,request,{id:1})).status,'1');
  assert.deepEqual(rows,[{id:51,type:'c',amount:'4.00',balance:'9.00'},{id:52,amount:'16.00',balance:'25.00',type:'c'}]);
  assert.equal((await refund.refundBooking(3,request,{id:1})).code,409);
  assert.equal(rows.length,2);
});
