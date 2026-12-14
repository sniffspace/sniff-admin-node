const { test } = require('node:test');
const assert = require('node:assert/strict');
const { checkBlocks } = require('../src/modules/builder/builder.blocks');

const check = (fields, sitePart = 'site_header', mode = 'publish') =>
  checkBlocks({ sections: [], ...fields }, { sitePart, mode });
const group = (links) => [{ slot: 'primary', title: 'Explore', links }];
const link = { label: 'Member trips', target: '/my-account', audience: 'signed_in' };
const notice = { enabled: true, text: 'See our travel tips', link_text: 'travel tips', url: '/tips' };

test('shared header preserves nested links, audiences and its editable announcement', () => {
  const fields = { navigation: group([{ label: 'Trips', target: '/trips', children: [link] }]), notice };
  assert.deepEqual(check(fields).content, { sections: [], ...fields });
  assert.equal(check({ navigation: group([link]) }).ok, true);
  assert.equal(check({ navigation: group([{ ...link, children: [{ ...link, target: '//other.test' }] }]) }).ok, false);
  assert.equal(check({ navigation: group([{ ...link, audience: 'unknown' }]) }).ok, false);
  assert.equal(check({ navigation: group([{ ...link, children: {} }]) }).ok, false);
  assert.equal(check({ navigation: group(Array(61).fill(link)) }).ok, false);
});

test('announcements validate their audience-visible message and optional link before publication', () => {
  assert.equal(check({ notice: { enabled: false, text: '', link_text: '', url: '' } }).ok, true);
  assert.equal(check({ notice: { ...notice, text: 'x'.repeat(300), link_text: '', url: '' } }).ok, true);
  assert.equal(check({ notice: { ...notice, text: 'x'.repeat(301) } }).ok, false);
  assert.equal(check({ notice: { ...notice, link_text: 'absent' } }).ok, false);
  assert.equal(check({ notice: { ...notice, url: '' } }).ok, false);
  assert.equal(check({ notice: { ...notice, url: 'data:text/plain,test' } }).ok, false);
  assert.equal(check({ notice: { ...notice, url: '' } }, 'site_header', 'draft').ok, true);
  assert.equal(check({ notice }, 'site_footer').ok, false);
  assert.equal(check({ notice }, 'page').ok, false);
});
