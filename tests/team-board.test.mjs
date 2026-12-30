import test from "node:test";
import assert from "node:assert/strict";
import handler, { boardRequest } from "../netlify/functions/team-board.mjs";
import { usernameOf, resolveIdentity } from "../netlify/functions/_shared/profiles.mjs";
import { maskIdentities } from "../netlify/functions/_shared/private-identities.mjs";

const account = { email: "visitor@example.test" };
const profile = { id: "stable-id", username: "Test_123", email: account.email, hide_email: true };
function stub(role, staff = false) {
  const member = { ...profile, board_role: role };
  return {
    async query(sql) {
      if (sql.includes("FROM wiki_settings")) return { rows: [{ visibility: "public", editing_mode: "open" }] };
      if (sql.includes("FROM wiki_members")) return { rows: staff ? [{ email: account.email, role: "wiki_editor" }] : [] };
      if (sql.includes("FROM cf_profiles")) return { rows: [member] };
      if (sql.includes("FROM cf_cards") && (role || staff)) return { rows: [] };
      throw new Error("Unexpected query " + sql);
    },
  };
}

test("anonymous requests and cross-origin writes are refused before database access", async () => {
  const url = "https://carbonfrontier.net/api/team-board";
  assert.equal((await handler(new Request(url))).status, 401);
  assert.equal((await handler(new Request(url, {
    method: "POST", headers: { origin: "https://external.example" },
  }))).status, 403);
});

test("public wiki editing gives no access to team data or mutations", async () => {
  for (const body of [null, { action: "grant" }, { action: "create" }]) {
    assert.equal((await boardRequest(stub(null), account, false, body)).status, 403);
  }
  const info = await boardRequest(stub(null), account, true, null);
  assert.deepEqual(await info.json(), { canBoard: false, username: profile.username, hideEmail: true });
});

test("board roles and assigned editors can view cards but cannot grant access", async () => {
  for (const client of [stub("tester"), stub("developer"), stub("contributor"), stub(null, true)]) {
    const result = await boardRequest(client, account, false, null);
    assert.equal(result.status, 200);
    assert.ok(!(await result.text()).includes(account.email));
    const attempt = await boardRequest(client, account, false, { action: "grant", role: "tester" });
    assert.equal(attempt.status, 403);
  }
});

test("hidden identities are masked in staff and backup fields, and handles still resolve", async () => {
  const data = {
    viewer: { authenticated: true, email: account.email },
    audit: [{ actor: account.email, targetEmail: "visible@example.test" }],
    backup: { assignedBy: account.email, author_email: account.email, email: account.email },
  };
  const db = stub("tester");
  await maskIdentities(data, db);
  assert.equal(data.viewer.email, account.email);
  assert.equal(data.audit[0].targetEmail, "visible@example.test");
  assert.equal(data.audit[0].actor, "@Test_123");
  assert.deepEqual(Object.values(data.backup), Array(3).fill("@Test_123"));
  assert.equal(await resolveIdentity(db, data.audit[0].actor), account.email);
});

test("usernames cannot be emails, empty, too short or longer than 24 characters", () => {
  for (const name of [null,""," @person","ab","a".repeat(25),account.email]) assert.equal(usernameOf(name), null);
  assert.equal(usernameOf(" Test_123 "), profile.username);
});

test("renaming is scoped to the current account and preserves privacy and board access", async () => {
  const client = stub("tester");
  const query = client.query;
  let writes = 0;
  client.query = async (sql, params) => {
    if (!sql.startsWith("UPDATE cf_profiles")) return query(sql);
    writes++;
    assert.match(sql, /SET username=\$1 WHERE email=\$2 AND username=\$3/);
    assert.deepEqual(params, ["NewName", account.email, profile.username]);
    return { rows: writes === 1 ? [{ ...profile, username: params[0], board_role: "tester" }] : [] };
  };
  const change = { action: "rename", previous: profile.username, username: "NewName",
    email: "someone-else@example.test", hideEmail: false };
  const rename = data => boardRequest(client, account, true, data);
  assert.equal((await rename({ ...change, username: "a" })).status, 400);
  assert.equal((await rename({ ...change, username: null })).status, 400);
  assert.deepEqual(await (await rename(change)).json(), { username: "NewName", hideEmail: true, canBoard: true });
  assert.equal((await rename(change)).status, 409);
  assert.equal(writes, 2);
});
