const assert = require("node:assert/strict");
const test = require("node:test");
const sharp = require("sharp");
const pages = require("../src/modules/pages/pages.helper");
const media = require("../src/modules/builder/builder.media");
const {checkOptions} = require("../src/modules/builder/builder.config");

test("a page picture can be replaced in its configured S3 bucket without a shared media folder", async (t) => {
  const keys = ["APP_MEDIA_DIR","AWS_S3_BUCKET","AWS_REGION","BUILDER_MEDIA_ORIGINS","LIVE_BACKEND_BASE_URL"];
  const old = Object.fromEntries(keys.map(key=>[key,process.env[key]]));
  t.after(()=>{for(const key of keys) {if(old[key]===undefined) delete process.env[key]; else process.env[key]=old[key];}});
  delete process.env.APP_MEDIA_DIR; delete process.env.BUILDER_MEDIA_ORIGINS;
  process.env.AWS_S3_BUCKET="synthetic-media"; process.env.AWS_REGION="ap-southeast-2";process.env.LIVE_BACKEND_BASE_URL="http://visitor.example.test";
  const origin="https://synthetic-media.s3.ap-southeast-2.amazonaws.com";
  assert.ok(checkOptions().mediaOrigins.includes(origin));
  const screen={screen:"about",sections:[{id:"final_section",type:"full_banner_section",enabled:true,data:{image:"about.webp"}}]};
  t.mock.method(global,"fetch",async()=>new Response(JSON.stringify({success:"1",data:{key:"about",screen,picture_sizes:{"about.webp":{width:80,height:40}}}}),{status:200}));
  const stored=origin+"/page-builder/2026/12/test-80.webp";
  let expectedWidth=80, expectedHeight=40;
  const upload=t.mock.method(media,"upload",async file=>{
    const size=await sharp(file.buffer).metadata(); assert.equal(size.width,expectedWidth);assert.equal(size.height,expectedHeight);
    return {status:"1",code:200,data:{url:stored,type:"picture",width:80,height:40}};
  });
  const buffer=await sharp({create:{width:120,height:90,channels:3,background:"#404040"}}).png().toBuffer();
  const result=await pages.picture("about","sections/final_section/data/image",{originalname:"garden.png",buffer},{id:1,user:{}});
  assert.equal(result.code,200);assert.equal(result.data.value,stored);assert.equal(upload.mock.callCount(),1);
  expectedWidth=120;expectedHeight=90;
  global.fetch.mock.mockImplementation(async()=>new Response(JSON.stringify({success:"1",data:{key:"about",screen}}),{status:200}));
  const absent=await pages.picture("about","sections/final_section/data/image",{originalname:"garden.png",buffer},{id:1,user:{}});
  assert.equal(absent.code,200);assert.equal(absent.data.width,120);assert.equal(absent.data.height,90);assert.equal(upload.mock.callCount(),2);
});
