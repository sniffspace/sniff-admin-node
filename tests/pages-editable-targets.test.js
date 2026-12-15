const {test} = require('node:test');
const assert = require('node:assert/strict');
const {inventory, check} = require('../src/modules/pages/pages.content');
const options = {pictureExists: () => false};

test('exposes host headings, separate phone wording, static cards and individual FAQ lines', () => {
  const screen = {screen:'become_host',sections:[
    {id:'headings_section',data:{yard:'Yard',faq:'Questions'}},
    {id:'hero_section',data:{primary_cta:'Create host account'}},
    {id:'share_section',data:{mobile_body:'Phone text'}},
    {id:'yard_section',data:{items:[{title:'Yard',image:'yard.webp'}]}},
    {id:'faq_section',data:{cta_label:'List now',items:[{question:'Question?',answer_blocks:[{type:'paragraph',text:'Answer'}]}]}},
  ]};
  const entries=['headings_section/data/yard','headings_section/data/faq','hero_section/data/primary_cta',
    'share_section/data/mobile_body','yard_section/data/items/0/title','faq_section/data/items/0/question',
    'faq_section/data/items/0/answer_blocks/0/text','faq_section/data/cta_label'].map(name => ({path:'sections/'+name,value:'Revised'}));
  const result=check(screen,entries,options);
  assert.deepEqual(result.errors,{});
  assert.equal(result.edits.length,entries.length);
  assert.equal(inventory(screen).sections[3].fields.find(f=>f.path.endsWith('0/image'))?.kind,'picture');
});

test('only known home step words and gallery pictures can be edited, never live records or navigation', () => {
  const screen={screen:'home',sections:[
    {id:'how_sniffspace_works_section',data:{columns:[{id:'guest',title:'Guest',cta:{label:'Explore',route:'/find'},steps:[{title:'First',detail:'Details'}]}]}},
    {id:'gallery_section',data:{images:['gallery/one.webp']}},
    {id:'about_section',data:{mobile_text:'Intro',read_more_label:'More'}},
    {id:'stats_section',data:{items:[{label:'Visits',value:42}]}},
  ]};
  const wanted=['how_sniffspace_works_section/data/columns/0/title','how_sniffspace_works_section/data/columns/0/steps/0/detail',
    'how_sniffspace_works_section/data/columns/0/cta/label','about_section/data/mobile_text','about_section/data/read_more_label'];
  const result=check(screen,wanted.map(path=>({path:'sections/'+path,value:'Revised'})),options);
  assert.deepEqual(result.errors,{});
  const bad=['how_sniffspace_works_section/data/columns/0/cta/route','how_sniffspace_works_section/data/columns/0/id',
    'gallery_section/data/images/0','stats_section/data/items/0/value','about_section/data/__proto__/title'];
  const rejected=check(screen,bad.map(path=>({path:'sections/'+path,value:'Untrusted'})),options);
  assert.equal(Object.keys(rejected.errors).length,bad.length);
  assert.equal(rejected.edits.length,0);
  assert.equal(inventory(screen).sections[1].fields.find(f=>f.path.endsWith('images/0'))?.kind,'picture');
});

test('page actions and individual help labels are available without opening their routes', () => {
  const screen={screen:'not_found',primary_action:'Home',secondary_action:'Find',help_links:[{label:'Help',route:'/support'}]};
  const result=check(screen,['primary_action','secondary_action','help_links/0/label','help_links/0/route'].map(key=>({path:'page/'+key,value:'Revised'})),options);
  assert.deepEqual(Object.keys(result.errors),['page/help_links/0/route']);
  assert.equal(result.edits.length,3);
});
