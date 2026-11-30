const { test } = require('node:test');
const assert = require('node:assert/strict');
const gateway = require('../src/services/gateway.service');
const { paymentForRecord } = require('../src/modules/bookings/bookings.payment');

test('reads the exact Stripe reference and distinguishes a zero fee from missing amounts', async (t) => {
  process.env.STRIPE_SECRET_KEY = 'sk_test_fixture';
  const urls = [];
  t.mock.method(gateway.transport, 'fetch', async (url) => {
    urls.push(url);
    return { ok: true, status: 200, json: async () => ({ id: 'pi_abc', currency: 'aud', amount: 2000, status: 'succeeded', latest_charge: {
      id: 'ch_abc', amount_captured: 2000, amount_refunded: 0, balance_transaction: { currency:'aud', fee: 0, net:2000 }, payment_method_details: { card: {brand:'visa',last4:'4444'} }
    }, client_secret: 'private_secret' }) };
  });
  const p = await paymentForRecord({payment_method:'1',transcation_id:'pi_abc'}, false);
  assert.match(urls[0], /payment_intents\/pi_abc\?/);
  assert.equal(p.status, 'succeeded');
  assert.equal(p.fee.value, '0.00');
  assert.equal(p.refunded.value,'0.00');
  assert.doesNotMatch(JSON.stringify(p), /4444|private_secret/);
});
test('looks up the precise PayPal capture and keeps an unavailable refund amount unknown', async (t) => {
  process.env.PAYPAL_CLIENT_ID = 'fixture'; process.env.PAYPAL_CLIENT_SECRET = 'fixture';
  gateway._resetToken();
  const urls=[];
  t.mock.method(gateway.transport,'fetch',async url => {
    urls.push(url); return {ok:true,status:200,json:async()=>url.endsWith('/token') ? {access_token:'fixture',expires_in:300} :
      {id:'9XY00000000000001',status:'PARTIALLY_REFUNDED',amount:{value:'18.00',currency_code:'AUD'},payer:{email_address:'private@example.com'}}};
  });
  const p=await paymentForRecord({payment_method:'0',transcation_id:'9XY00000000000001'},false);
  assert.match(urls[1], /captures\/9XY00000000000001$/); assert.equal(p.status,'PARTIALLY_REFUNDED');
  assert.equal(p.refunded,null); assert.doesNotMatch(JSON.stringify(p),/private@example/);
});
test('legacy and wallet records never search unrelated payments', async(t)=>{
  const f=t.mock.method(gateway.transport,'fetch',()=>{throw Error('unexpected request');});
  for (const pm of ['1','2']) assert.equal((await paymentForRecord({payment_method:pm,transcation_id:'old local ref'},false)).source,'booking');
  assert.equal(f.mock.callCount(),0);
});
