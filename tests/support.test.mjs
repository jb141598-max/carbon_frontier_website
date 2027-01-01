import { test } from "node:test";
import assert from "node:assert/strict";
import handler from "../netlify/functions/cf-support.mjs";
import { linkSupport, receiveSupport } from "../netlify/functions/_shared/support.mjs";
import { createHash, randomUUID } from "node:crypto";

test("support ingress rejects browser calls before accessing the database", async () => {
  for (const headers of [{}, {"x-cf-support":"incorrect"}]) {
    const req = new Request("https://carbonfrontier.net/api/cf-support", { method:"POST", headers });
    assert.equal((await handler(req)).status, 401);
  }
});
test("codes are stored as digests, consumed once and bound to the board member", async () => {
  let stored, linked;
  const client = { async query(sql, values) {
    if (sql.includes("SELECT l.member_id")) return { rows:[] };
    if (sql.includes("INSERT INTO cf_support_codes")) {
      assert.match(sql, /5 minutes/);
      stored = values[1];
    }
    if (sql.includes("DELETE FROM cf_support_codes")) {
      assert.match(sql, /expires_at>NOW/);
      if (values[0] !== stored) return { rows:[] };
      stored = null;
      return { rows:[{ moderator:"123" }] };
    }
    if (sql.includes("INSERT INTO cf_support_links")) linked = values;
  } };
  const { code } = await (await receiveSupport(client, { action:"pair", moderator:"123" })).json();
  assert.equal(stored, createHash("sha256").update(code).digest("hex"));
  const body = { action:"support_link", code };
  assert.equal((await linkSupport(client, "a", body)).status, 200);
  assert.deepEqual(linked, ["a","123"]);
  assert.equal((await linkSupport(client, "b", body)).status, 400);
});
test("only new notifications for linked on-duty team members trigger push", async () => {
  let sent = 0;
  const body = { action:"notify", ticket:randomUUID(), moderators:["12","23"] };
  const pool = { async query(sql, args) {
    assert.match(sql, /l.moderator=ANY/);
    assert.match(sql, /wiki_members/);
    assert.match(sql, /ON CONFLICT DO NOTHING/);
    assert.deepEqual(args,[body.moderators,body.ticket]);
    return { rows: sent ? [] : [{ id:4 }] };
  } };
  async function push(_, ids) { sent++; assert.deepEqual(ids,[4]); }
  await receiveSupport(pool, body, push);
  await receiveSupport(pool, body, push);
  assert.equal(sent, 1);
  for (const moderators of [["0"], [13], Array(101).fill("1"), null]) {
    assert.equal((await receiveSupport(pool, { ...body, moderators }, push)).status,400);
  }
});
test("Roblox reads its own link, refuses new pairing while linked and unlinks only the shown account", async () => {
  const member = randomUUID();
  let linked = true;
  const pool = { async query(sql, values) {
    assert.equal(values[0], "123");
    if (sql.includes("DELETE FROM cf_support_links")) {
      assert.match(sql, /moderator=\$1 AND member_id=\$2/);
      assert.match(sql, /DELETE FROM cf_support_codes/);
      if (values[1] === member) linked = false;
      return {};
    }
    assert.match(sql, /WHERE l.moderator=\$1/);
    return { rows: linked ? [{ member_id:member, username:"BoardUser", email:"private" }] : [] };
  }};
  const call = async (action, id) => (await receiveSupport(pool, { action, moderator:"123", member:id })).json();
  const expected = { ok:true, linked:true, member, username:"BoardUser" };
  assert.deepEqual(await call("status"), expected);
  assert.deepEqual(await call("pair"), expected);
  assert.deepEqual(await call("unlink", randomUUID()), expected);
  assert.deepEqual(await call("unlink", member), { ok:true, linked:false });
  assert.deepEqual(await call("status"), { ok:true, linked:false });
  assert.deepEqual(await call("unlink", member), { ok:true, linked:false });
});
test("invalid moderator requests never touch the database", async () => {
  for (const body of [{action:"status",moderator:1}, {action:"unlink",moderator:"123"},
    {action:"unlink",moderator:"123",member:"invalid"}, {action:"test",moderator:"123"},
    {action:"test",moderator:"0",member:randomUUID()}]) {
    assert.equal((await receiveSupport(null, body)).status,400);
  }
});

test("the board reads only the signed-in moderator’s open calls while on duty", async () => {
  const member = randomUUID(), ticket = randomUUID();
  let linked = false, queries = 0;
  const db = { async query(sql, args) {
    if (sql.includes("INSERT INTO cf_moderator_audit")) {
      assert.equal(JSON.parse(args[0])[0].actor,"123");
      return { rows:[] };
    }
    if (sql.includes("FROM cf_support_queue")) {
      queries++;
      assert.deepEqual(args,[member,"123"]);
      assert.match(sql,/l.member_id=ANY\(q.audience\)/);
      assert.match(sql,/NOT q.closed/);
      assert.match(sql,/35 seconds/);
      assert.match(sql,/10 minutes/);
      return { rows:[{ticket,issue:"Vehicle",age:8}] };
    }
    assert.equal(args[0],member);
    return {rows:linked ? [{moderator:"123", duty_until:args[1] || 0}] : []};
  }};
  const request = async body => (await linkSupport(db,member,{...body,moderator:"999",member:randomUUID()})).json();
  assert.deepEqual(await request({action:"support_duty",onDuty:true}),{linked:false});
  linked = true;
  assert.equal((await request({action:"support_menu"})).remaining,0);
  assert.equal(queries,0);
  const result = await request({action:"support_duty",onDuty:true});
  assert.ok(result.remaining>7190 && result.remaining<=7200);
  assert.deepEqual(result.calls,[{ticket,issue:"Vehicle or AI driver stuck",age:8}]);
  assert.equal((await request({action:"support_duty",onDuty:false})).remaining,0);
  assert.equal(queries,1);
});

test("closed tickets ignore delayed heartbeats and invalid shifts are rejected", async () => {
  const ticket = randomUUID();
  const db = { async query(sql,args) {
    assert.match(sql,/WHERE NOT cf_support_queue.closed/);
    assert.equal(args[0],ticket);
    return { rows:[] };
  }};
  const msg = {action:"notify",ticket,created:Math.floor(Date.now()/1000),issue:"Factory",moderators:["123"]};
  assert.equal((await receiveSupport(db,msg,assert.fail)).status,200);
  for (const body of [{...msg,issue:"private text"},{...msg,created:0},{...msg,created:msg.created-600},{action:"close",ticket:""},
    {action:"shift",moderator:"123",untilTime:Date.now(),write:true}]) {
    assert.equal((await receiveSupport(null,body)).status,400);
  }
});

test("support tests use only the current link and never create a call or inbox item", async () => {
  const member = randomUUID();
  const body = { action:"test", moderator:"123", member, moderators:["999"], endpoint:"ignored" };
  const account = { member_id:member, username:"BoardUser", allowed:true, registered:true };
  const device = { ...account, endpoint:"first", private_key:"private" };
  let rows = [], current = [];
  const pool = { async query(sql, args) {
    assert.doesNotMatch(sql, /INSERT|DELETE/);
    if (sql.includes("UPDATE cf_push_devices")) {
      assert.match(sql, /l.moderator=\$1 AND l.member_id=\$2::uuid/);
      assert.match(sql, /wiki_members/);
      assert.match(sql, /a.allowed AND d.member_id=a.member_id/);
      assert.match(sql, /last_test_at < NOW\(\) - INTERVAL '10 seconds'/);
      assert.deepEqual(args, ["123",member]);
      return { rows };
    }
    assert.deepEqual(args, ["123"]);
    return { rows:current };
  }};
  const sent = [];
  const run = async () => (await receiveSupport(pool, body, assert.fail, async (_, d, payload) => {
    sent.push([d.endpoint,payload]);
    return d.status || "accepted";
  })).json();
  assert.deepEqual(await run(), { ok:true, linked:false, test:"changed" });
  current = [{ ...account, member_id:randomUUID() }];
  assert.equal((await run()).test,"changed");
  rows = [{ ...account, allowed:false }];
  assert.equal((await run()).test,"ineligible");
  rows = [{ ...account, registered:false }];
  assert.equal((await run()).test,"disabled");
  rows = [account];
  assert.equal((await run()).test,"cooldown");
  assert.equal(sent.length,0);
  rows = [device, { ...device, endpoint:"second" }];
  assert.deepEqual(await run(), { ok:true, linked:true, member, username:"BoardUser", test:"sent", accepted:2 });
  assert.deepEqual(sent.map(([url]) => url),["first","second"]);
  const { testId } = sent[0][1];
  assert.match(testId,/^[a-f0-9-]{36}$/);
  for (const [,payload] of sent) assert.deepEqual(payload,{kind:"test",supportTest:true,testId});
  rows[1].status = "failed";
  assert.equal((await run()).test,"partial");
  rows = [rows[1]];
  assert.equal((await run()).test,"failed");
  rows[0].status = "expired";
  assert.equal((await run()).test,"disabled");
});

test("checking a linked shift is read-only and a concurrent first sync preserves the dashboard change",async()=>{
  const body={action:"shift",moderator:"123",untilTime:90,write:false};
  for(const duty of [undefined,0,345,null]) {
    const calls=[];
    const db={async query(sql,params) {
      calls.push(sql.split(" ")[0]);
      assert.equal(params[0],body.moderator);
      if(sql.startsWith("UPDATE")) {
        assert.equal(params[2],false);
        assert.match(sql,/duty_until IS NULL/);
        return {rows:[]};
      }
      return {rows:duty===undefined ? [] : [{duty_until:calls.length===1?duty:456}]};
    }};
    const result=await (await receiveSupport(db,body)).json();
    assert.equal(result.untilTime,duty===null?456:duty??90);
    assert.deepEqual(calls,duty===null?["SELECT","UPDATE","SELECT"]:["SELECT"]);
  }
});
