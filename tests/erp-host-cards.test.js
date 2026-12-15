const { test } = require('node:test');
const assert = require('node:assert/strict');
const { inventory, check, fingerprint, groupHostEdits, staleOf } = require('../src/modules/pages/pages.content');
const { listFromEdit } = require('../src/modules/pages/pages.lists');
const options = { pictureExists: () => false };
const first = { title: 'Same title', location: 'Brisbane', youtube_url: 'https://www.youtube.com/watch?v=8FPianrBP3o' };
const screen = { screen:'become_host', sections:[
  {id:'successful_hosts_section', type:'video_cards', data:{items:[first]}},
  {id:'yard_section', type:'checklist', data:{items:[{title:'Large',image:'yard.webp'}]}},
  {id:'seeking_section', type:'interest_cards', data:{items:[{title:'Grass',image:'grass.webp'}]}},
  {id:'hero_section', type:'hero_copy', data:{primary_cta:'Get started',button_url:''}},
  {id:'faq_section', type:'faq', data:{items:[{question:'What?',answer:'This.'}],cta_label:'List a space',button_url:''}},
]};
const fields = inventory(screen).sections.flatMap(section => section.fields);
const video = fields.find(field => field.path === 'sections/successful_hosts_section/data/items');

test('host cards are independent repeatable lists, including empty, duplicate, move and restore', () => {
  assert.equal(fields.filter(field => field.kind === 'list').length, 3);
  assert.deepEqual(video.keys.map(spec => spec.key), ['title', 'location', 'youtube_url']);
  for (const field of fields.filter(field => field.kind === 'list')) {
    const path = field.path;
    assert.deepEqual([field.min, field.max, field.fixed], [0, null, false]);
    for (const count of [0, 2, 101]) {
      const value = Array.from({length:count}, (_,i) => ({...field.value[0], title:'Card ' + (i % 2)}));
      const saved = check(screen, [{path,value}], options);
      assert.deepEqual(saved.errors, {});
      assert.deepEqual(listFromEdit(field, saved.edits[0]), value);
    }
  }
  assert.ok(fields.some(field => field.path.endsWith('items/0/question')));
});

test('YouTube accepts watch, short, share and embed links, and rejects unsafe or incomplete input', () => {
  assert.ok(video);
  const save = youtube_url => check(screen, [{path:video.path,value:[{...video.value[0],youtube_url}]}], options);
  for (const url of ['https://youtu.be/abcdefghijk?t=30','https://www.youtube.com/watch?v=abcdefghijk','https://youtube.com/shorts/abcdefghijk','https://www.youtube-nocookie.com/embed/abcdefghijk']) {
    const result=save(url);
    assert.deepEqual(result.errors,{});
    assert.equal(result.edits[0].value[0].youtube_url,'https://www.youtube.com/watch?v=abcdefghijk');
  }
  for (const url of ['', 'https://example.test/watch?v=abcdefghijk','https://youtu.be.example.test/abcdefghijk','https://youtube.com/embed/x','https://user@youtu.be/abcdefghijk','javascript:alert(1)','https://youtu.be/abcdefghijk/more','https://youtu.be/abcdefghijk?'+'x'.repeat(500)]) {
    assert.ok(save(url).errors[video.path+'/0/youtube_url'],url);
  }
});

test('older host title and picture edits survive new list editing without reviving stale edits', () => {
  const path='sections/yard_section/data/items';
  const entry={path:path+'/0/title', value:'Edited', was:fingerprint('Large')};
  const old={...entry,was:fingerprint('Changed')};
  const edits=groupHostEdits(screen,[entry]);
  assert.equal(edits[0].path,path);
  assert.equal(edits[0].value[0].title,'Edited');
  assert.equal(staleOf(screen,edits).size,0);
  assert.ok(staleOf(screen,groupHostEdits(screen,[old])).has(old.path));
  assert.equal(screen.sections[1].data.items[0].title,'Large');
});

test('only supported destinations are offered, with anchor, secure web and page addresses', () => {
  const home = {screen:'home',sections:[
    {id:'hosting_safety_section',data:{cta:{route:'/default',label:'More'}}},
    {id:'how_sniffspace_works_section',data:{columns:[{cta:{route:'/default',label:'Find'}}]}},
    {id:'about_section',data:{route:'/about-us',read_more_label:'About'}},
    {id:'stats_section',data:{route:'/protected'}},
  ]};
  for (const [model, name] of [[home,'hosting_safety_section/data/cta/route'],[home,'how_sniffspace_works_section/data/columns/0/cta/route'],[home,'about_section/data/route'],[screen,'hero_section/data/button_url']]) {
    const path='sections/'+name;
    for(const value of ['/contact','#yard_section','https://example.test/path?foo=1']) assert.deepEqual(check(model,[{path,value}],options).errors,{});
    for(const value of ['//example.test','#','https://person@example.test','javascript:alert(1)','https://']) assert.ok(check(model,[{path,value}],options).errors[path]);
  }
  assert.ok(check(home,[{path:'sections/stats_section/data/route',value:'/other'}],options).errors['sections/stats_section/data/route']);
});
