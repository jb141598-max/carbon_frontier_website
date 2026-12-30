import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { cardEvents, notificationRequest, validEndpoint } from "../netlify/functions/_shared/board-notifications.mjs";

const members = [
  { id: "owner", labels: [1,2] },
  { id: "tester", labels: [1,2,3] },
  { id: "other", labels: [1] },
];
const card = { id: 5, creator: "owner", targets: [1,2], status: "Testing", priority: "High" };

test("notify new matches once, skip the actor and keep unchanged assignments quiet", () => {
  const personal = { ...card, assignee: "tester", targets: [] };
  const assigned = [{ recipient: "tester", card_id: 5, kind: "assignment", detail: "Assigned to you" }];
  assert.deepEqual(cardEvents(members,"owner",personal), assigned);
  assert.deepEqual(cardEvents(members,"owner",card), assigned);
  assert.deepEqual(cardEvents(members,"owner",card,personal), []);
  assert.deepEqual(cardEvents(members,"owner",personal,card), []);
  assert.deepEqual(cardEvents(members,"owner",card,{ ...card, targets: [4] }), assigned);
  assert.deepEqual(cardEvents(members,"owner",{ ...card, targets: [] },card), []);
});

test("combine changes and deduplicate replies for an assigned creator", () => {
  const moved = { ...card, status: "Done", priority: "Normal" };
  assert.deepEqual(cardEvents(members,"owner",moved,card), [
    { recipient:"tester", card_id:5, kind:"change", detail:"Moved to Done · Priority changed to Normal" }
  ]);
  const replies = cardEvents(members,"other",card,null,true);
  assert.deepEqual(replies.map(r => r.recipient), ["owner","tester"]);
  assert.equal(replies.every(r => r.kind === "reply"), true);
  assert.deepEqual(cardEvents(members,"tester",{...card,targets:[]},null,true).map(r=>r.recipient), ["owner"]);
});

test("push subscription URLs must use a supported HTTPS service", () => {
  for (const host of ["web.push.apple.com","fcm.googleapis.com","updates.push.services.mozilla.com","wns2-bl2p.notify.windows.com"]) {
    assert.equal(validEndpoint("https://" + host + "/token"), true);
  }
  for (const url of ["http://fcm.googleapis.com/token","https://example.org/token","https://fcm.googleapis.com.example.org/token",
    "https://fcm.googleapis.com:8080/token","invalid",null]) assert.equal(validEndpoint(url), false);
});

test("read state, devices and preferences belong to the signed-in member", async () => {
  const calls = [];
  const db = { query: async (sql, args) => { calls.push(args); return { rows: [] }; } };
  const run = data => notificationRequest(db, {id:"me"}, {member_id:"other",recipient:"other",...data});
  assert.equal((await run({action:"preferences",assignments:true})).status,400);
  assert.equal((await run({action:"mark_read",id:null})).status,400);
  await run({action:"inbox"});
  await run({action:"mark_read",id:20,all:true});
  await run({action:"preferences",assignments:false,replies:true,changes:false});
  await run({action:"unsubscribe",endpoint:"device"});
  assert.deepEqual(calls,[["me"],["me",20,true],[false,true,false,"me"],["device","me"]]);
});

test("the service worker shows only a card reference and opens the corresponding private thread", async () => {
  const handlers = {};
  let message, opened, task;
  const self = {
    addEventListener(type, fn) { handlers[type] = fn; },
    location: {origin:"https://carbonfrontier.net"},
    registration: {async showNotification(title, options) { message = options; }},
    clients: {async matchAll() { return []; }, async openWindow(url) { opened = url; }}
  };
  runInNewContext(readFileSync(new URL("../board-sw.js", import.meta.url),"utf8"), {self,URL});
  const waitUntil = promise => { task = promise; };
  handlers.push({ data:{ json:()=>({kind:"reply",card:12,notice:23,title:"Private title"}) }, waitUntil });
  await task;
  assert.equal(message.body, "New reply on card #12");
  handlers.notificationclick({ notification:{...message,close(){}}, waitUntil });
  await task;
  assert.equal(opened,"https://carbonfrontier.net/board?card=12&notice=23");
});

test("test pushes require a registered endpoint for this account and respect the device cooldown", async () => {
  const endpoint = "https://fcm.googleapis.com/fcm/send/example";
  let registered = false;
  const db = { query: async (sql, params) => {
    assert.deepEqual(params, ["me", endpoint]);
    if (sql.startsWith("UPDATE cf_push_devices")) {
      assert.match(sql, /d\.member_id=\$1 AND d\.endpoint=\$2/);
      assert.match(sql, /last_test_at < NOW\(\) - INTERVAL '10 seconds'/);
      return { rows: [] };
    }
    assert.match(sql, /SELECT 1 FROM cf_push_devices WHERE member_id=\$1 AND endpoint=\$2/);
    return { rows: registered ? [{}] : [] };
  }};
  const run = url => notificationRequest(db, { id: "me" }, {
    action: "test_push", member_id: "other", endpoint: url
  });
  assert.equal((await run("https://example.org/device")).status, 400);
  assert.equal((await run(endpoint)).status, 410);
  registered = true;
  assert.equal((await run(endpoint)).status, 429);
});

test("a test push displays its own fixed message and opens the inbox without a card", async () => {
  const handlers = {};
  let message, opened, task;
  const self = {
    addEventListener(type, fn) { handlers[type] = fn; },
    location: {origin:"https://carbonfrontier.net"},
    registration: {async showNotification(title, options) { message = options; }},
    clients: {async matchAll() { return []; }, async openWindow(url) { opened = url; }}
  };
  runInNewContext(readFileSync(new URL("../board-sw.js", import.meta.url),"utf8"), {self,URL});
  const waitUntil = promise => { task = promise; };
  handlers.push({ data:{ json:()=>({kind:"test",card:12,notice:23}) }, waitUntil });
  await task;
  assert.match(message.body, /^Test successful!/);
  handlers.notificationclick({ notification:{...message,close(){}}, waitUntil });
  await task;
  assert.equal(opened,"https://carbonfrontier.net/board?inbox=1");
  handlers.push({ data:{ json:()=>({kind:"test",supportTest:true}) }, waitUntil });
  await task;
  assert.match(message.body, /^Moderator test received/);
  handlers.notificationclick({ notification:{...message,close(){}}, waitUntil });
  await task;
  assert.equal(opened,"https://carbonfrontier.net/board?support=1");
  handlers.push({ data:{ json:()=>({kind:"support",notice:42}) }, waitUntil });
  await task;
  handlers.notificationclick({ notification:{...message,close(){}}, waitUntil });
  await task;
  assert.equal(opened,"https://carbonfrontier.net/board?support=1&notice=42");
});

test("test and assignment pushes request sound and signal only open board tabs", async () => {
  const handlers = {}, messages = [];
  const tab = path => ({ url: "https://carbonfrontier.net" + path, postMessage: data => messages.push(data) });
  const self = {
    addEventListener(type, fn) { handlers[type] = fn; },
    registration: {async showNotification(title, options) { assert.equal(options.silent, false); }},
    clients: {async matchAll(options) {
      assert.equal(options.includeUncontrolled, true);
      return [tab("/board?card=8"), tab("/wiki"), tab("/board/"), tab("/board-extra")];
    }}
  };
  runInNewContext(readFileSync(new URL("../board-sw.js", import.meta.url),"utf8"), {self,URL});
  const send = msg => new Promise((resolve,reject) => handlers.push({
    data:{json:()=>msg}, waitUntil: task => task.then(resolve,reject)
  }));
  await send({kind:"test",testId:"current"});
  await send({kind:"assignment",card:8,notice:77});
  await send({kind:"test",supportTest:true,testId:"support"});
  assert.equal(messages.length,6);
  assert.equal(messages[4].supportTest,true);
  assert.equal(messages[4].testId,"support");
  assert.equal(messages[0].testId,"current");
  assert.equal(messages[2].notice,77);
  assert.ok(messages.every(m=>m.type==="cf-board-push" && m.shown));
});
