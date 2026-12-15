const assert = require('node:assert/strict');
const test = require('node:test');
const { checkBlocks } = require('../src/modules/builder/builder.blocks');
const { footerDefaults } = require('../src/modules/builder/builder.navigation');
const support = { enabled: true, text: 'Contact our team', link_text: 'our team', url: '/contact' };
const footer = { support, logo_alt: 'Sniffspace', show_columns: false, copyright: '© {year}',
  google_url: 'https://example.test/google', show_apple: true, show_social: false };
const check = (settings, sitePart = 'site_footer') => checkBlocks({ sections: [], footer_settings: settings }, { sitePart, mode: 'publish' });

test('only the footer stores its own validated wording, store links, switches and support note', () => {
  assert.deepEqual(check(footer).content?.footer_settings, footer);
  assert.equal(check(footer, 'site_header').ok, false);
  for (const invalid of [
    { support: { ...support, link_text: 'missing' } }, { google_url: 'javascript:bad' },
    { logo: 'https://user@example.test' }, { show_social: 'false' }, { unexpected: true },
    { copyright: '<b>Bad</b>' }, { copyright: '{email}' }, { store_google_name: 'x'.repeat(81) },
  ]) assert.equal(check(invalid).ok, false);
  for (const n of [79, 80]) assert.equal(check({ store_google_name: 'x'.repeat(n) }).ok, true);
  assert.equal(check({ support: { ...support, enabled:false, text:'' } }).ok, true);
});

test('original footer settings are read without saving deployment addresses in a new draft', () => {
  const settings = footerDefaults({ footer:{ brand:{ download_label:'Get the app' }, support_note:support,
    store_links:{ google_play:{ url:'{{APP_PUBLIC_ANDROID_STORE_URL}}' } } },
    managed_content:{ text:{ copyright:{value:'© {year}'} }, sections:{footer_store_links:{enabled:false}} } });
  assert.equal(settings.show_store, false);
  assert.equal(settings.download_label, 'Get the app');
  assert.equal(settings.copyright, '© {year}');
  assert.equal(settings.support.text, support.text);
  assert.ok(!settings.google_url);
  assert.equal(check(settings).ok, true);
});
