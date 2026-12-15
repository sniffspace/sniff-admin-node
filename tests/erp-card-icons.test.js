const { test } = require('node:test');
const assert = require('node:assert/strict');
const sharp = require('sharp');
const media = require('../src/modules/builder/builder.media');
const { inventory, check } = require('../src/modules/pages/pages.content');
const pages = require('../src/modules/pages/pages.helper');

const path = 'sections/benefits_cards_section/data/cards';
const screen = { screen:'benefits', sections:[{ id:'benefits_cards_section', type:'icon_cards', enabled:true,
  data:{ cards:[{icon:'bone-icon',title:'Welcome',body:'Dogs welcome.'}] } }] };

test('an uploaded icon survives duplicate and draft validation without changing the built-in fallback', () => {
  const list = inventory(screen).sections[0].fields.find(field => field.path === path);
  assert.equal(list.keys.filter(key => key.key === 'icon_url' && key.kind === 'picture').length, 1);
  const name = 'pages/benefits-123456789abc.webp';
  const item = { ...list.value[0], icon_url:name };
  const verify = value => check(screen, [{path,value}], {pictureExists:file => file === name});
  const draft = verify([list.value[0], item, item]);
  assert.deepEqual(draft.edits[0].text.map(card => [card.icon,card.icon_url]), [['bone-icon',undefined],['bone-icon',name],['bone-icon',name]]);
  for (const icon_url of ['https://unknown.invalid/icon.png','pages/benefits-123456789abd.webp','javascript:alert(1)']) {
    assert.ok(verify([{...item,icon_url}]).errors[path+'/0/icon_url']);
  }
  const legacy = { origin:0,icon:'bone-icon',title:'Another title',body:'<p>Dogs welcome.</p>' };
  assert.equal(verify([legacy]).edits[0].text[0].icon,legacy.icon);
  assert.ok(verify([{...legacy,icon:'unknown'}]).errors[path+'/0/icon']);
  screen.sections[0].data.cards[0].icon_url = '';
  assert.equal(inventory(screen).sections[0].fields[0].keys.filter(key => key.key === 'icon_url').length,1);
  delete screen.sections[0].data.cards[0].icon_url;
});

test('the icon slot accepts validated raster files, keeps transparent edges and rejects invalid card paths', async t => {
  const key = 'LIVE_BACKEND_BASE_URL';
  const before = process.env[key];
  process.env[key]='http://visitor.example.test';
  t.after(()=>{ if(before===undefined) delete process.env[key]; else process.env[key]=before; });
  t.mock.method(global,'fetch',async()=>new Response(JSON.stringify({success:'1',data:{key:'benefits',screen}})));
  t.mock.method(media,'storageProblem',()=>null);
  const stored = t.mock.method(media,'upload',async file=>{
    const image = sharp(file.buffer);
    const meta = await image.metadata();
    assert.deepEqual([meta.width,meta.height,meta.format,meta.hasAlpha],[96,96,'webp',true]);
    const raw = await image.ensureAlpha().raw().toBuffer();
    assert.equal(raw[3],0);
    assert.equal(raw[4*(96*48+48)+3],255);
    return {status:'1',data:{url:'https://media.example.test/page-builder/icon.webp'}};
  });
  const buffer = await sharp({create:{width:128,height:64,channels:3,background:'#13674b'}}).png().toBuffer();
  const upload = (suffix,file={originalname:'leaf.png',buffer}) => pages.picture('benefits',path+suffix,file,{id:1,user:{}});
  assert.equal((await upload('/0/icon_url')).code,200);
  for (const suffix of ['/0/icon','/1/icon_url','/0/title','/-1/icon_url','/0/icon_url/extra']) assert.equal((await upload(suffix)).code,400);
  for (const file of [{originalname:'x.svg',buffer},{originalname:'x.png',buffer:Buffer.from('<svg width="80" height="80"></svg>')},
    {originalname:'x.png',buffer:Buffer.alloc(5242881)}, {originalname:'x.png',buffer:Buffer.from('bad')}]) {
    assert.equal((await upload('/0/icon_url',file)).code,400);
  }
  assert.equal(stored.mock.callCount(),1);
});
