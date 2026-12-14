const test = require('node:test');
const assert = require('node:assert/strict');
const { checkBlocks } = require('../src/modules/builder/builder.blocks');
const check = (part, fields) => checkBlocks({ sections: [], ...fields }, { sitePart: part, mode: 'publish' });
test('site pictures and footer social overrides belong to their shared parts', () => {
  const brand = { logo: 'https://media.example.test/brand.webp', share_image: 'https://media.example.test/share.jpg' };
  const social = { facebook: 'https://www.facebook.com/example', instagram: '' };
  assert.deepEqual(check('site_header', { brand }).content?.brand, brand);
  assert.deepEqual(check('site_footer', { social }).content?.social, social);
  assert.equal(check('site_footer', { brand }).ok, false);
  assert.equal(check('site_header', { social }).ok, false);
  assert.equal(check('site_header', { brand: { logo: 'file:///tmp/logo' } }).ok, false);
  assert.equal(check('site_footer', { social: { facebook: '//other.example' } }).ok, false);
  assert.equal(check('site_footer', { social: { absent: '' } }).ok, false);
});
