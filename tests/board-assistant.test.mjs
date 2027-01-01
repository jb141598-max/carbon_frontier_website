import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { authorizeAssistant, discordSource, pairing } from "../netlify/functions/_shared/board-assistant.mjs";

test("only server message links are accepted and variants map to a single report", () => {
  const path = "/channels/111111111111111111/222222222222222222/333333333333333333";
  for (const host of ["discord.com","canary.discord.com","ptb.discord.com","discordapp.com"]) {
    assert.equal(discordSource("https://" + host + path + "/?ref=copy#123"), "https://discord.com" + path);
  }
  for (const invalid of ["javascript:void(0)", "https://discord.com@malicious.example" + path,
    "https://discord.com" + path.replace("111111111111111111","@me"), "https://discord.com/channels/123", true]) {
    assert.equal(discordSource(invalid), false);
  }
  assert.equal(discordSource(""), null);
});

test("pairing requires ownership and only a public fingerprint can be registered", async () => {
  for (const action of ["connect_assistant","assistant_status","disconnect_assistant"]) {
    assert.equal((await pairing(null, { canManageEditors:true }, {action})).status,403);
  }
  assert.equal((await pairing(null, { canManageAdmins:true }, {
    action:"connect_assistant", fingerprint:"cfboard_" + "a".repeat(64)
  })).status,400);
});

test("device credentials grant only board reads, comments, creates and edits", async () => {
  const key = "cfboard_" + "a".repeat(64);
  const digest = createHash("sha256").update(key).digest("hex");
  const client = {query: async (sql,[value]) => {
    assert.match(sql,/expires_at>now\(\)/);
    return {rows: value === digest ? [{}] : []};
  }};
  for (const body of [null, {action:"create"}, {action:"update"}, {action:"list_replies"}, {action:"reply",kind:"comment"}]) {
    assert.equal(await authorizeAssistant(client,key,false,body),null);
  }
  for (const action of ["reply","delete","remove_reply","edit_column","label_member","grant","set_roles","revoke","inbox","connect_assistant","disconnect_assistant","add_option"]) {
    assert.equal((await authorizeAssistant(client,key,false,{action,kind:"fixed"})).status,403);
  }
  assert.equal((await authorizeAssistant(client,key,true,null)).status,403);
  assert.equal((await authorizeAssistant(client,"cfboard_"+digest,false,null)).status,401);
  assert.equal((await authorizeAssistant({query:async()=>({rows:[]})},key,false,null)).status,401);
});
