import {test} from "node:test";
import assert from "node:assert/strict";
import {processRelease, hash} from "../netlify/functions/_shared/release-publish.mjs";
import {publicState, ownerRelease} from "../netlify/functions/_shared/releases.mjs";

// In-memory fixtures only. No network, stored credentials or production jobs.
function fixture() {
  const files={}, chunks=new Map(), sent=[];
  for (const name of ["menu","world"]) {
    const data=Buffer.from('<roblox version="4"><Item class="Workspace" name="'+name+'"/></roblox>');
    const sha=hash(data);
    files[name]={name:name+".rbxlx",size:data.length,sha,parts:[sha]};
    chunks.set(name+"/"+sha,data);
  }
  const at=Math.floor(Date.now()/1000)-60;
  const row={revision:8,state:{plan:{id:"qa",phase:"scheduled",at,files,results:{},restart:true,
    name:"new",version:"2"},live:{name:"prior",version:"1",files:structuredClone(files)},
    gate:"open",minimum:{world:7,menu:4}}};
  const db={async query(sql,args) {
    if(sql.startsWith("SELECT revision,state")) return {rows:[structuredClone(row)]};
    assert.match(sql,/UPDATE cf_release_control/);
    if(args[0]!==row.revision) return {rows:[]};
    const emergency=row.state.emergency;
    row.state=JSON.parse(args[1]);
    if(emergency) row.state.emergency=emergency;
    return {rows:[{revision:++row.revision}]};
  }};
  const run=(revision=8,failAt)=>processRelease(db,revision,{get:async k=>chunks.get(k)},"mock",
    async (name,file)=>{
      sent.push(name);
      if(name===failAt) throw Error("Roblox HTTP 503");
      assert.match(await file.text(),new RegExp(name));
      return name==="world"?9:6;
    });
  return {db,row,chunks,sent,run};
}

test("simultaneous workers publish once in world then menu order and retain rollback files",async()=>{
  const {row,sent,run}=fixture();
  await Promise.all([run(),run()]);
  assert.deepEqual(sent,["world","menu"]);
  assert.equal(row.state.plan,null);
  assert.deepEqual(row.state.minimum,{world:9,menu:6});
  assert.equal(row.state.previous.version,"1");
  assert.ok(row.state.drainBefore>0);
  assert.equal(publicState(row).at,0);
});

test("a missing second file blocks both uploads and keeps the join hold",async()=>{
  const {row,chunks,sent,run}=fixture();
  chunks.delete("menu/"+row.state.plan.files.menu.sha);
  await run();
  assert.deepEqual(sent,[]);
  assert.equal(publicState(row).phase,"failed");
  assert.ok(publicState(row).at>0);
  assert.deepEqual(row.state.minimum,{world:7,menu:4});
});

test("partial publication stays held until manual recovery and never retries the first upload",async()=>{
  const {db,row,sent,run}=fixture();
  await run(8,"menu");
  assert.deepEqual(row.state.plan.results,{world:9});
  assert.equal(row.state.plan.phase,"failed");
  await run(row.revision);
  assert.deepEqual(sent,["world","menu"]);
  const action=(op,reviewed)=>ownerRelease(db,{canManageAdmins:true},{id:"owner"},{revision:row.revision,op,reviewed});
  assert.equal((await action("open")).status,400);
  assert.equal((await action("resolve",false)).status,400);
  assert.equal((await action("resolve",true)).status,200);
  assert.deepEqual(row.state.minimum,{world:9,menu:4});
  assert.equal(row.state.gate,"pause");
  assert.equal(row.state.previous,null);
  assert.equal(row.state.plan,null);
});

test("a stale worker, a future release and an emergency never open joins early",async()=>{
  const {row,sent,run}=fixture();
  await run(7);
  row.state.plan.at+=3600;
  await run();
  assert.deepEqual(sent,[]);
  row.state.plan.at-=3600;
  row.state.emergency={active:true,revision:3,reason:"saving"};
  await run();
  assert.equal(publicState(row).gate,"maintenance");
  assert.equal(publicState(row).emergencyRevision,3);
});
