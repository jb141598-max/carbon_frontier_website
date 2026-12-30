import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendAudit, readAudit } from "../netlify/functions/_shared/moderator-audit.mjs";
import ingress from "../netlify/functions/cf-support.mjs";

const sample = { id:randomUUID(), at:Date.now(), kind:"command", action:"addmoney",
  actor:"12", name:"Mod1", role:"Moderator", state:"applied", moneyBefore:15, moneyAfter:23 };
test("audit rejects unsigned writes, unrelated fields, raw messages and invalid balances",async()=>{
  const request=new Request("https://carbonfrontier.net/api/cf-support",{method:"POST",
    body:JSON.stringify({action:"audit",events:[sample]})});
  assert.equal((await ingress(request)).status,401);
  for (const events of [[],Array(41).fill(sample),[null],[{...sample,raw:"private"}],
    [{...sample,message:"unfiltered"}],[{...sample,moneyAfter:Infinity}],[{...sample,actor:"-1"}]]) {
    assert.equal((await appendAudit(null,events)).status,400);
  }
  const result=await appendAudit({query:async(sql,[values])=>{
    assert.match(sql,/ON CONFLICT\(event_id\) DO NOTHING/);
    assert.deepEqual(JSON.parse(values),[sample]);
  }},[sample]);
  assert.equal(result.status,200);
});
test("audit is owner-only, no-store, parameterized and paginated",async()=>{
  for (const viewer of [{},{canManageEditors:true},{canManageAdmins:false}]) {
    assert.equal((await readAudit(null,viewer,{owner:true})).status,403);
  }
  const owner={canManageAdmins:true};
  assert.equal((await readAudit(null,owner,{kind:"invalid"})).status,400);
  const result=await readAudit({query:async(sql,params)=>{
    assert.equal(params[1],"mod1");
    assert.ok(!sql.includes("mod1"));
    return {rows:Array.from({length:51},(_,i)=>({event:sample,sequence:String(100-i)}))};
  }},owner,{search:"@Mod1",kind:"money"});
  assert.equal(result.headers.get("cache-control"),"no-store");
  const page=await result.json();
  assert.equal(page.events.length,50);
  assert.equal(page.cursor.seq,"51");
});
