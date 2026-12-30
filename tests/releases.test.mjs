import {test} from "node:test";
import assert from "node:assert/strict";
import {ownerRelease,publicState,releaseReport,validFile} from "../netlify/functions/_shared/releases.mjs";
import {publishFile,hash} from "../netlify/functions/_shared/release-publish.mjs";

test("emergency controls are owner-only and independent of the publisher",async()=>{
  const request={op:"emergency",emergencyRevision:0,active:true,reason:"saving",minutes:15};
  const actor={id:"private-owner"}, owner={canManageAdmins:true};
  assert.equal((await ownerRelease(null,{},actor,request)).status,403);
  const now=Math.floor(Date.now()/1000);
  const plan={phase:"publishing",started:now,at:now-5,id:"launch",restart:true};
  const row={revision:42,state:{plan,gate:"pause",minimum:{menu:1,world:3}}};
  let writes=0;
  const db={async query(sql,params){
    if(sql.startsWith("SELECT revision,state")) return {rows:[structuredClone(row)]};
    assert.match(sql,/jsonb_set/);
    if(params[1] !== (row.state.emergency?.revision||0)) return {rows:[]};
    row.state.emergency=JSON.parse(params[0]);
    writes++;
    return {rows:[{revision:row.revision}]};
  }};
  const change=async edits=>(await ownerRelease(db,owner,actor,{...request,...edits})).status;
  for(const edits of [{reason:"unapproved"},{minutes:-1},{minutes:"5"},{active:1}])
    assert.equal(await change(edits),400);
  assert.equal(writes,0);
  assert.equal(await change({}),200);
  assert.equal(await change({active:false}),409);
  const live=publicState(row);
  assert.equal(live.gate,"maintenance");
  assert.equal(live.reason,"saving");
  assert.equal(live.emergencyRevision,1);
  assert.ok(live.estimate>=now+900);
  assert.equal(publicState(row,now+2000).gate,"maintenance");
  assert(!JSON.stringify(live).includes(actor.id));
  assert.equal(await change({emergencyRevision:1,reason:"servers",minutes:0}),200);
  assert.equal(publicState(row).estimate,0);
  assert.equal(await change({emergencyRevision:2,active:false}),200);
  assert.equal(publicState(row).gate,"pause");
  assert.equal(publicState(row).phase,"publishing");
  assert.equal(row.revision,42);
  assert.equal(row.state.emergency.history.length,3);
});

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

import {gzipSync} from "node:zlib";
import {latestPublished,importPlace,partSize} from "../netlify/functions/_shared/release-sources.mjs";

test("staging versions use the highest published revision across pages and fixed sources",async()=>{
  const calls=[];
  const request=async(url,opts)=>{
    assert.equal(opts.headers["x-api-key"],"read");
    assert.equal(opts.redirect,"error");
    const {pathname,searchParams}=new URL(url);
    assert.equal(searchParams.get("filter"),"published == true");
    const path=pathname.slice("/assets/v1/".length);
    calls.push(path);
    const page=searchParams.get("pageToken");
    return Response.json({assetVersions:[
      {path:path+"/100",published:false},{path:path+(page?"/27":"/4"),published:true}
    ],nextPageToken:page?"":"token + /"});
  };
  assert.deepEqual(await latestPublished(["menu","world"],"read",request),{menu:27,world:27});
  assert.deepEqual(new Set(calls),new Set(["assets/116720661110641/versions","assets/98680981636145/versions"]));
  for(const list of [[],["world","world"],["73409814018903"],["constructor"]])
    await assert.rejects(latestPublished(list,"read",request),/Select/);
  await assert.rejects(latestPublished(["menu"],"read",async()=>Response.json({assetVersions:[]})),/Publish TestMenu/);
  await assert.rejects(latestPublished(["menu"],"read",async()=>Response.json({assetVersions:[
    {path:"assets/98680981636145/versions/9",published:true}]})),/verify/);
});

test("a versioned import isolates credentials, validates the file and stores immutable chunks",async()=>{
  const file=Buffer.concat([Buffer.from("3c726f626c6f782189ff0d0a1a0a","hex"),Buffer.alloc(partSize)]);
  const parts=new Map();
  const store={set:async(k,v,opts)=>{assert(opts.onlyIfNew);parts.set(k,Buffer.from(v))}};
  let location="https://c0.rbxcdn.com/file", content=gzipSync(file);
  const request=async(url,opts)=>{
    assert.equal(opts.redirect,"error");
    if(url===location){
      assert.equal(opts.headers,undefined);
      return new Response(content);
    }
    assert.equal(url,"https://apis.roblox.com/asset-delivery-api/v1/assetId/116720661110641/version/27");
    assert.equal(opts.headers["x-api-key"],"read");
    return Response.json({location});
  };
  const pull=()=>importPlace(store,"menu",27,"read",request);
  const result=await pull();
  assert(validFile(result));
  assert.equal(result.name,"TestMenu-v27.rbxl");
  assert.equal(result.sha,hash(file));
  assert.deepEqual(Buffer.concat(result.parts.map(id=>parts.get("menu/"+id))),file);
  content="error".repeat(100);
  await assert.rejects(pull(),/valid Roblox/);
  location="https://c0.rbxcdn.com.example.org/file";
  await assert.rejects(pull(),/address/);
  assert.equal(parts.size,2);
});

test("imports and import failures never send countdowns or holds to Roblox",()=>{
  for(const phase of ["importing","import_failed"]){
    const reply=publicState({revision:3,state:{gate:"open",plan:{at:500,id:"private",phase,restart:true}}},600);
    assert.equal(reply.at,0);
    assert.equal(reply.phase,"idle");
    assert.equal(reply.restart,false);
    assert.equal(reply.gate,"open");
  }
});

import {launchFiles} from "../netlify/functions/_shared/release-publish.mjs";

test("latest at launch refreshes changed builds and rejects stale or incomplete snapshots",async()=>{
  const data=Buffer.from('<roblox version="4"><Item class="Workspace"/></roblox>');
  const original={name:"old.rbxlx",size:data.length,sha:hash(data),parts:[hash(data)]};
  const plan={sources:{world:262,menu:20},files:{menu:original,world:original}};
  const stored=new Map();
  let world=264,menu=20;
  const request=async url=>{
    if(url.includes("/versions?")){
      const path=new URL(url).pathname.slice("/assets/v1/".length);
      const v=path.includes("98680981636145")?world:menu;
      return Response.json({assetVersions:[{published:true,path:path+"/"+v},{published:false,path:path+"/"+(v+1)}]});
    }
    if(url.endsWith("/version/264")) return Response.json({location:"https://c0.rbxcdn.com/264"});
    if(url==="https://c0.rbxcdn.com/264") return new Response(data);
    return new Response(null,{status:403});
  };
  const load=()=>launchFiles(plan,{set:async(k,v)=>stored.set(k,v)},"mock",request);
  const builds=await load();
  assert.deepEqual(builds.sources,{world:264,menu:20});
  assert.equal(builds.files.world.name,"TestBuildWorld-v264.rbxlx");
  assert.equal(builds.files.menu,original);
  assert.equal(stored.size,1);
  world=261;
  await assert.rejects(load(),/older test build/);
  world=264; menu=21;
  await assert.rejects(load(),/HTTP 403/);
  assert.deepEqual(plan.sources,{world:262,menu:20});
});
