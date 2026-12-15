const { test } = require('node:test');
const assert = require('node:assert/strict');
const { pageOf } = require('../src/modules/pages/pages.registry');
const { inventory, check } = require('../src/modules/pages/pages.content');
const sample = { managed_content: { text: { welcome: { value: 'Hello {name}', enabled: true } } } };
const options = { pictureExists: () => false };

test('public screens have their own editor and a required variable cannot be discarded', () => {
  for (const key of ['find_space', 'space_details', 'egift_card', 'gift_card_view', 'promotional']) {
    assert.ok(pageOf(key), key);
    const screen = { screen:key, ...sample };
    const path = 'page/managed_content/text/welcome/value';
    assert.ok(inventory(screen).page_fields.some(field => field.path === path));
    for (const value of ['Hello', '{other}', '{name}{name}', '<script>{name}</script>']) {
      assert.ok(check(screen, [{ path, value }], options).errors[path], value);
    }
    assert.equal(check(screen, [{ path, value:'Welcome {name}' }], options).edits.length, 1);
  }
});

test('the incident and confirmation wording is editable without offering hidden rules or form configuration', () => {
  const key = 'guest_injury_incident_report';
  assert.ok(pageOf(key));
  const screen = { screen:key, sections:[{ id:'form_section', enabled:true, data:{
    labels:{ success_title:'Thank you' }, fields:{ dog:{ label:'Dog', required:true, pattern:'x' } },
    email:{ subject:'Do not change' }, captcha:{ site_key:'test' },
  } }] };
  const base = 'sections/form_section/data/';
  const good = [base+'fields/dog/label', base+'labels/success_title'];
  const bad = [base+'fields/dog/required',base+'fields/dog/pattern',base+'email/subject',base+'captcha/site_key','sections/form_section/enabled','page/builder_layout'];
  const result = check(screen, [...good,...bad].map(path => ({ path, value: path.endsWith('enabled') ? false : 'New wording' })), options);
  assert.deepEqual(result.edits.map(edit => edit.path), good);
  assert.deepEqual(Object.keys(result.errors).sort(), bad.sort());
});
