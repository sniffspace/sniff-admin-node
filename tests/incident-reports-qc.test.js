const {test}=require('node:test');
const assert=require('node:assert/strict');
const request=require('supertest');
const app=require('../src/bootstrap/app');
const service=require('../src/modules/incidents/incidents.service');
const {sequelize}=require('../src/bootstrap/database');
const fakeDb=require('./_fake-db');
const laravel=require('../src/services/laravel.service');
const {unlock,access}=require('./_identity-access');

test('incident reports require their own permissions and the session access code for private answers and attachments',async t=>{
  const users=[1,2].map(id=>({id,roll_id:id,firstname:'Admin',lastname:'Test',email:'masked@example.test',active:'1',is_deleted:'0',is_2fa_enable:'0',emailverification:'1'}));
  const db=fakeDb.install({Roll:[{id:1,name:'Admin',access_level:'all',access_type:'all'},{id:2,name:'Other',access_level:'admin',access_type:'selected'}],User:users,ModuleAction:[],RollAction:[]});
  t.after(()=>{db.restore();access._reset();});
  t.mock.method(laravel,'checkEmailPassword',async email=>({result:'valid',user:{id:email==='one@example.test'?1:2,email,lastname:'Tester'}}));
  const calls=[];
  t.mock.method(sequelize,'query',async(sql,o)=>{
    calls.push({sql,args:o?.replacements});
    if(sql.includes('COUNT(*)'))return [[{total:1}]];
    if(sql.includes('FROM dtm_guest_injury_report r'))return [[{id:3,reference:'GIR-TEST',booking_number:'5009',space_id:4,user_id:6,status:'new'}]];
    if(sql.includes('FROM dtm_guest_injury_report_answers'))return [[{id:5,answer_text:'Fixture answer'}]];
    if(sql.includes('FROM dtm_guest_injury_report_files'))return [[]];
    if(sql.includes('FROM dtm_guest_injury_report_logs') || sql.includes('FROM dtm_booking'))return [[]];
    if(sql.startsWith('INSERT INTO dtm_guest_injury_report_logs'))return [4,1];
    return [[]];
  });
  assert.equal((await request(app).get('/api/incident-reports')).status,401);
  const sign=async(email)=>(await request(app).post('/api/auth/sign-in').send({email,password:'pw'})).body.data.token;
  const token=await sign('one@example.test'), limited=await sign('two@example.test');
  const get=(path,tok=token)=>request(app).get('/api/incident-reports'+path).set('Authorization','Bearer '+tok);
  assert.equal((await get('',limited)).status,403);assert.equal((await get('/3/files/8')).status,403);
  assert.equal((await get('?status=unknown')).status,400);
  assert.equal((await get('?booking_number=5009')).status,400);
  assert.equal((await get('?status=new&booking_number=5009&space_id=4')).body.data.rows.length,1);
  assert.deepEqual((await get('/3')).body.data.answers,[]);
  unlock(token);assert.equal((await get('/3')).body.data.answers[0].answer_text,'Fixture answer');
  assert.equal((await get('/3/files/8')).status,404);
  assert.ok(calls.some(x=>x.sql.includes("report_id=:id AND id=:fileId") && Number(x.args.id)===3 && Number(x.args.fileId)===8));
  assert.ok(calls.some(x=>x.args?.action==='VIEW'));
});
test('shared invitation references resolve to the reporting guest or the common parent',()=>{
 const rows=[{id:3,ref_id:9,user_id:31},{id:4,ref_id:9,user_id:32}];
 assert.equal(service.bookingLink(rows,32),4);assert.equal(service.bookingLink(rows,0),9);
});
test('a status change and its audit commit together and a stale review cannot overwrite it',async t=>{
 let state='new';const events=[];
 t.mock.method(sequelize,'transaction',async fn=>fn({fake:true}));
 t.mock.method(sequelize,'query',async(sql,{replacements:p,transaction})=>{assert.ok(transaction);
 if(sql.startsWith('SELECT'))return [[{status:state}]];if(sql.startsWith('UPDATE'))state=p.status;else events.push(JSON.parse(p.changes));return [1,1];});
 assert.equal((await service.changeStatus(3,{previous:'new',status:'reviewed'},2)).code,200);
 assert.equal((await service.changeStatus(3,{previous:'new',status:'closed'},2)).code,409);
 assert.equal(state,'reviewed');assert.deepEqual(events,[{from:'new',to:'reviewed'}]);
});
