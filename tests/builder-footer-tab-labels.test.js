const assert = require('node:assert/strict');
const test = require('node:test');
const { checkBlocks } = require('../src/modules/builder/builder.blocks');
const { footerDefaults } = require('../src/modules/builder/builder.navigation');

test('phone navigation exposes short labels and preserves the protected routes', () => {
  const defaults = footerDefaults({ mobile_bottom_nav: [
    { key: 'host', label: 'Wishlist', protected: true, route: '/wishlist' },
    { key: 'profile', label: 'Profile', guest_label: 'Login', route: '/profile' },
  ] });
  assert.equal(defaults.tab_host, 'Wishlist');
  assert.equal(defaults.tab_profile, 'Profile');
  assert.equal(defaults.tab_login, 'Login');
  assert.ok(!('route' in defaults));
  const check = fields => checkBlocks({ sections: [], footer_settings: fields }, { sitePart:'site_footer', mode:'publish' }).ok;
  assert.ok(check({ ...defaults, show_footer:false }));
  for (const key of ['tab_explore', 'tab_host', 'tab_bookings', 'tab_chats', 'tab_profile', 'tab_login']) {
    for (const size of [11, 12, 13]) assert.equal(check({ [key]: 'x'.repeat(size) }), size <= 12);
    assert.equal(check({ [key]: '<script>' }), false);
    assert.equal(check({ [key]: {} }), false);
  }
  assert.ok(!check({ tab_route:'/help' }));
});
