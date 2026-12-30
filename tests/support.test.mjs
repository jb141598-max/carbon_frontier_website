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
