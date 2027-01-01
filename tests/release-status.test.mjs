import {test} from "node:test";
import assert from "node:assert/strict";
import {heartbeat,watchRelease} from "../netlify/functions/_shared/release-status.mjs";
import {releaseReport,dashboardRelease,places} from "../netlify/functions/_shared/releases.mjs";

const now=1_800_000_000;
const request={place:places.world,version:12,session:"abababab-1234-5678-90ab-0123456789ab",status:"ready",players:4};
function fixture() {
  const f={reads:0,reports:0,entry:null,gate:"open"};
  let serial=0;
  f.store={
    async getWithMetadata(){return structuredClone(f.entry);},
    async setJSON(key,data,opts={}) {
      if(opts.onlyIfNew && f.entry || opts.onlyIfMatch && f.entry?.etag!==opts.onlyIfMatch)
        return {modified:false};
      f.entry={data,etag:String(++serial)};
      return {modified:true};
    }
  };
  f.read=async()=>{
    f.reads++;
    return {status:{ok:true,gate:f.gate,at:f.at},phase:f.phase};
  };
  f.poll=(time,read=f.read)=>heartbeat(read,async()=>{f.reports++;},time,()=>f.store);
  return f;
}
test("idle servers share four SQL reads and no writes over a day of 30s polls",async()=>{
  const f=fixture();
  for(let t=0;t<86400;t+=30) {
    const status=await f.poll(now+t);
    assert.equal(status.gate,"open");
    if(t%21600) assert.equal(status.now,now+t);
  }
  assert.equal(f.reads,4);
  assert.equal(f.reports,0);
});
test("dashboard watches expire, and stale readers cannot overwrite an owner change",async()=>{
  for(const cold of [true,false]) {
    const f=fixture();
    if(!cold) await f.poll(now-21600);
    await f.poll(now,async()=>{
      const prev=await f.read();
      await watchRelease(now,f.store);
      f.gate="maintenance";
      return prev;
    });
    assert.equal((await f.poll(now+1)).gate,"maintenance");
    f.gate="open";
    await f.poll(now+119);
    assert.equal(f.reports,2);
    await f.poll(now+121);
    await f.poll(now+122);
    assert.equal(f.reports,2);
    assert.equal(f.reads,cold?4:5);
  }
});
test("an idle maintenance hold stays closed without polling SQL until the owner acts",async()=>{
  const f=fixture();
  f.gate="maintenance";
  for(let t=0;t<3600;t+=5) assert.equal((await f.poll(now+t)).gate,"maintenance");
  assert.equal(f.reads,1);
  await watchRelease(now+3600,f.store);
  f.gate="open";
  assert.equal((await f.poll(now+3601)).gate,"open");
  assert.equal(f.reads,2);
});
test("last 90 seconds, import and publication always use fresh state",async()=>{
  const f=fixture();
  f.at=now+300;
  f.phase="scheduled";
  await f.poll(now);
  await f.poll(now+209);
  assert.equal(f.reads,1);
  await f.poll(now+210);
  f.phase="publishing";
  await f.poll(now+300);
  f.phase="importing";
  await f.poll(now+303);
  assert.equal(f.reads,4);
  assert.equal(f.reports,3);
});
test("server inputs are checked on cache hits, and no private approval data is cached",async()=>{
  const f=fixture();
  const db={async query(sql){
    assert.match(sql,/^SELECT revision,state/);
    return {rows:[{revision:9,state:{gate:"open",minimum:{menu:1,world:2},live:{files:"private"}}}]};
  }};
  const report=b=>releaseReport(db,b,()=>f.store);
  assert.equal((await report(request)).status,200);
  assert.ok(!JSON.stringify(f.entry).includes("private"));
  assert.equal((await report({...request,version:0})).status,400);
  assert.equal((await report({...request,place:"other"})).status,400);
  assert.equal((await report({...request,session:"invalid"})).status,400);
  assert.equal((await report({place:"116720661110641"})).status,200);
});
test("unavailable cache falls back to SQL and staging never writes reports",async()=>{
  let reports=0;
  const db={async query(sql){
    if(sql.includes("INSERT INTO cf_release_servers")) {reports++;return {};}
    return {rows:[{revision:4,state:{minimum:{},emergency:{active:true,revision:2}}}]};
  }};
  const offline=()=>{throw Error("unavailable");};
  for(const b of [request,{place:"116720661110641"}]) {
    const r=await releaseReport(db,b,offline);
    assert.equal((await r.json()).gate,"maintenance");
  }
  assert.equal(reports,1);
});
test("only owners can invalidate, and failed invalidation never commits a change",async()=>{
  const b={op:"emergency",emergencyRevision:0,active:true,reason:"saving",minutes:5};
  const owner={canManageAdmins:true};
  const f=fixture();
  assert.equal((await dashboardRelease(null,{},null,b,assert.fail)).status,403);
  assert.equal((await dashboardRelease(null,owner,null,b,async()=>{throw Error("offline");})).status,503);
  const db={async query(sql){
    assert.ok(f.entry.data.liveUntil>0);
    if(sql.startsWith("SELECT")) return {rows:[{revision:1,state:{}}]};
    assert.match(sql,/jsonb_set/);
    return {rows:[{revision:1}]};
  }};
  assert.equal((await dashboardRelease(db,owner,{id:"owner"},b,t=>watchRelease(t,f.store))).status,200);
});
