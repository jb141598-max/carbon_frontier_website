import {test} from "node:test";
import assert from "node:assert/strict";
import {checkClock,wakeClock} from "../netlify/functions/_shared/release-wakeup.mjs";
import {ownerRelease} from "../netlify/functions/_shared/releases.mjs";

const now = Math.floor(Date.now()/1000);
function fixture(plan=null) {
  const f = {reads:0, sent:[], row:{revision:5,state:{plan}}};
  let item=null, serial=0;
  f.store = {
    async getWithMetadata() { return structuredClone(item); },
    async setJSON(key,data,opts={}) {
      if ((opts.onlyIfNew && item) || (opts.onlyIfMatch && item?.etag!==opts.onlyIfMatch))
        return {modified:false};
      item={data,etag:String(++serial)};
      return {modified:true,etag:item.etag};
    }
  };
  f.read = async()=>{f.reads++; return structuredClone(f.row);};
  f.tick = (time,read=f.read)=>checkClock(read,rev=>f.sent.push(rev),time,()=>f.store);
  return f;
}

test("one idle day checks SQL four times in 1,440 ticks",async()=>{
  const f=fixture();
  for(let i=0;i<1440;i++) await f.tick(now+i*60);
  assert.equal(f.reads,4);
  assert.deepEqual(f.sent,[]);
});

test("cold start picks up an existing scheduled launch and retries missed dispatches",async()=>{
  const f=fixture({phase:"scheduled", at:now+601});
  for(let i=0;i<=10;i++) await f.tick(now+i*60);
  assert.equal(f.reads,1);
  assert.deepEqual(f.sent,[]);
  await f.tick(now+660);
  await f.tick(now+720);
  assert.deepEqual(f.sent,[5,5]);
});

test("postponed and canceled releases are verified against SQL before dispatch",async()=>{
  const f=fixture({phase:"scheduled",at:now+60});
  await f.tick(now);
  f.row.state.plan.at=now+120;
  await f.tick(now+60);
  f.row.state.plan=null;
  await f.tick(now+120);
  assert.deepEqual(f.sent,[]);
  assert.equal(f.reads,3);
});

test("overlapping SQL reads cannot bury a new schedule, even during a cold start",async()=>{
  for(const cold of [true,false]) {
    const f=fixture();
    if(!cold) await f.tick(now-21600);
    await f.tick(now,async()=>{
      const old=await f.read();
      await wakeClock(f.store);
      return old;
    });
    await f.tick(now+60); // owner's SQL update still pending
    f.row={revision:6,state:{plan:{phase:"scheduled",at:now+120}}};
    await f.tick(now+120);
    assert.deepEqual(f.sent,[6]);
  }
});

test("failed blob read still dispatches a due job, and active work keeps timeout checks",async()=>{
  const f=fixture({phase:"scheduled",at:now});
  const get=f.store.getWithMetadata;
  f.store.getWithMetadata=async()=>{throw Error("unavailable");};
  await f.tick(now);
  f.store.getWithMetadata=get;
  f.row.state.plan={phase:"importing",at:now+3000,importStarted:now};
  await f.tick(now+60);
  await f.tick(now+960);
  f.row.state.plan={phase:"publishing",refreshing:true,started:now+960};
  await f.tick(now+1020);
  await f.tick(now+1920);
  assert.deepEqual(f.sent,[5,5,5]);
});

test("Release now wakes a sleeping clock before saving or returns an error without saving",async()=>{
  const f=fixture({phase:"scheduled",at:now+7200});
  await f.tick(now);
  const db={async query(sql,args) {
    if(sql.startsWith("SELECT")) return {rows:[await f.read()]};
    f.row={revision:6,state:JSON.parse(args[1])};
    return {rows:[{revision:6}]};
  }};
  const change=wake=>ownerRelease(db,{canManageAdmins:true},{id:"owner"},{op:"now",revision:5},wake);
  assert.equal((await change(async()=>{throw Error("offline");})).status,503);
  assert.equal(f.row.revision,5);
  assert.equal((await change(()=>wakeClock(f.store))).status,200);
  await f.tick(now+60);
  assert.deepEqual(f.sent,[6]);
});
