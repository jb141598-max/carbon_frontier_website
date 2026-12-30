import {test} from "node:test";
import assert from "node:assert/strict";
import {ownerRelease,publicState,releaseReport,validFile} from "../netlify/functions/_shared/releases.mjs";
import {publishFile,hash} from "../netlify/functions/_shared/release-publish.mjs";

test("owner required and game reports cannot read private approval data",async()=>{
  assert.equal((await ownerRelease(null,{canManageEditors:true},null,{op:"read",owner:true})).status,403);
  assert.equal((await releaseReport(null,{place:"98680981636145"})).status,400);
  const reply=publicState({revision:1,state:{gate:"pause",minimum:{},plan:{at:5000,files:{name:"private"}}}});
  assert.equal(reply.gate,"pause");
  assert(!JSON.stringify(reply).includes("private"));
});
test("upload manifests allow only supported files and complete digests",()=>{
  const sha=hash("synthetic"), valid={name:"Next.rbxl",size:128,sha,parts:[sha]};
  assert(validFile(valid));
  for(const edit of [{name:"upload.zip"},{parts:[]},{size:129*1024*1024},{sha:""}])
    assert(!validFile({...valid,...edit}));
});
test("Roblox publishing requires an explicit matching public revision",async()=>{
  const file=new Blob(["synthetic"]);
  let sent=0;
  async function run(result){
    return publishFile("world",file,"mock",async(url,opts)=>{
      assert.equal(opts.redirect,"error");
      if(opts.method==="PATCH"){
        assert.equal(url,"https://apis.roblox.com/assets/v1/assets/73409814018903");
        assert.equal(JSON.parse(opts.body.get("request")).published,true);
        sent++;
        return Response.json({path:"operations/1"});
      }
      assert.equal(url,"https://apis.roblox.com/assets/v1/operations/1");
      return Response.json({done:true,response:result});
    },async()=>{});
  }
  const ok={path:"assets/73409814018903",isPublished:true,revisionId:"245"};
  assert.equal(await run(ok),245);
  await assert.rejects(run({...ok,isPublished:false}));
  await assert.rejects(run({...ok,path:"assets/98680981636145"}));
  assert.equal(sent,3);
});
