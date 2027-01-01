import test from "node:test";
import assert from "node:assert/strict";
import handler, { boardRequest } from "../netlify/functions/team-board.mjs";
import { PRIMARY_EMAIL } from "../netlify/functions/_shared/account-email.mjs";
import { usernameOf, resolveIdentity } from "../netlify/functions/_shared/profiles.mjs";
import { maskIdentities } from "../netlify/functions/_shared/private-identities.mjs";

const account = { email: "visitor@example.test" };
const profile = { id: "stable-id", username: "Test_123", email: account.email, hide_email: true };
function stub(role, staff = false, wikiRole = "wiki_editor") {
  const member = { ...profile, labels: [], board_role: role };
  return {
    async query(sql) {
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return { rows: [] };
      if (sql.includes("FROM wiki_settings")) return { rows: [{ visibility: "public", editing_mode: "open" }] };
      if (sql.includes("FROM wiki_members")) return { rows: staff ? [{ email: account.email, role: wikiRole }] : [] };
      if (sql.includes("AS unread,max(id) AS latest") && sql.includes("FROM cf_notifications")) return { rows: [{ unread: 0, linked:false }] };
      if (sql.includes("FROM cf_profiles")) return { rows: [member] };
      if (sql.includes("FROM cf_board_options")) return { rows: [
        { id: 1, kind: "team", name: "PC" }, { id: 2, kind: "team", name: "Mobile" },
        { id: 3, kind: "tag", name: "Mouse" }, { id: 4, kind: "category", name: "Regression" },
        { id: 5, kind: "priority", name: "Critical" }
      ] };
      if (sql.includes("FROM cf_board_columns") && (role || staff)) return { rows: [{ id: 1, name: "Backlog", color: "#aca9bc", description: "New requests", version: 1, cards: [] }] };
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

test("ordinary members and wiki editors can read columns but cannot manage them", async () => {
  for (const client of [stub("tester"), stub("developer"), stub("contributor"), stub(null, true)]) {
    const board = await (await boardRequest(client, account, false, null)).json();
    assert.equal(board.columns[0].color, "#aca9bc");
    assert.equal(board.columns[0].description, "New requests");
    for (const action of ["add_column", "edit_column", "delete_column", "reorder_columns"]) {
      const response = await boardRequest(client, account, false, { action, id: 1, version: 1 });
      assert.equal(response.status, 403);
    }
  }
});

test("admins must supply a name and hex dot color and cannot delete the last column", async () => {
  const client = stub(null, true, "admin");
  const query = client.query;
  const transaction = [];
  client.query = async sql => {
    if (["BEGIN", "ROLLBACK"].includes(sql)) return transaction.push(sql);
    return query(sql);
  };
  const run = body => boardRequest(client, account, false, body);
  assert.equal((await run({ action: "add_column", name: " ", color: "#abcdef" })).status, 400);
  assert.equal((await run({ action: "add_column", name: "Draft", color: "unknown" })).status, 400);
  assert.equal((await run({ action: "delete_column", id: 1, version: 1 })).status, 400);
  assert.deepEqual(transaction, ["BEGIN", "ROLLBACK"]);
});

test("column deletion preserves cards and only commits after moving them", async () => {
  const client = stub(null, true, "admin");
  const query = client.query;
  const operations = [];
  client.query = async (sql, values) => {
    if (sql.includes("FROM cf_cards c WHERE c.status=")) return { rows: [] };
    if (sql.includes("FOR UPDATE")) return { rows: [
      { id: 1, name: "Draft", version: 2 }, { id: 2, name: "Testing", version: 1 }
    ] };
    if (sql.startsWith("SELECT 1 FROM cf_cards")) return { rows: [{}] };
    if (sql.startsWith("SELECT")) return query(sql);
    operations.push([sql.split(" ")[0], values]);
    return { rows: [] };
  };
  const remove = destination => boardRequest(client, account, false, {
    action: "delete_column", id: 1, version: 2, destination,
  });
  assert.equal((await remove(1)).status, 409);
  assert.deepEqual(operations.pop(), ["ROLLBACK", undefined]);
  operations.length = 0;
  assert.equal((await remove(2)).status, 200);
  assert.deepEqual(operations, [
    ["BEGIN", undefined], ["UPDATE", ["Testing", "Draft"]], ["DELETE", [1]], ["COMMIT", undefined],
  ]);
});

test("reordering requires the current columns exactly once and preserves card data", async () => {
  const client = stub(null, true, "admin");
  const query = client.query;
  const writes = [];
  client.query = async (sql, values) => {
    if (sql.includes("FOR UPDATE")) return { rows: [{ id: 7 }, { id: 2 }, { id: 5 }] };
    if (sql.startsWith("SELECT")) return query(sql);
    if (sql.startsWith("UPDATE cf_board_columns SET sort_order=")) writes.push(values[0]);
    else assert.ok(["BEGIN", "ROLLBACK", "COMMIT"].includes(sql));
    return { rows: [] };
  };
  const move = (order, previous = [7, 2, 5]) => boardRequest(client, account, false, {
    action: "reorder_columns", previous, order,
  });
  assert.equal((await move([2, 5, 7], [2, 5, 7])).status, 409);
  for (const order of [[2, 5], [5, 5, 2], [7, 2, 1], [7, 2, 5, 11]]) {
    assert.equal((await move(order)).status, 400);
  }
  assert.equal((await move([2, 5, 7])).status, 200);
  assert.deepEqual(writes, [[2, 5, 7]]);
});

test("column descriptions can be set and cleared, with older clients preserving them", async () => {
  const client = stub(null, true, "admin");
  const query = client.query;
  const writes = [];
  client.query = async (sql, values) => {
    if (!sql.startsWith("UPDATE cf_board_columns")) return query(sql);
    writes.push(values[2]);
    return { rows: [{ id: 1 }] };
  };
  const edit = description => boardRequest(client, account, false, {
    action: "edit_column", id: 1, version: 1, name: "Backlog", color: "#aca9bc", description,
  });
  for (const invalid of [true, "x".repeat(501)]) assert.equal((await edit(invalid)).status, 400);
  for (const text of ["  New issues  ", "", undefined]) assert.equal((await edit(text)).status, 200);
  assert.deepEqual(writes, ["New issues", "", null]);
});

test("reply threads are private and use the signed-in author's identity", async () => {
  const post = { action: "reply", cardId: 22, kind: "fixed", message: "  Retested  ", author: "someone else" };
  for (const action of ["list_replies","reply","remove_reply"]) {
    const denied = await boardRequest(stub(null), account, false, { ...post, action });
    assert.equal(denied.status, 403);
  }
  const client = stub("tester");
  const query = client.query;
  let writes = 0;
  client.query = async (sql, values) => {
    if (sql.includes("FROM cf_cards c WHERE c.id=")) return { rows: [{ id: 22, targets: [] }] };
    if (["BEGIN","COMMIT"].includes(sql)) return;
    if (!sql.startsWith("INSERT INTO cf_card_replies")) return query(sql);
    writes++;
    assert.deepEqual(values, [22, profile.id, "fixed", "Retested"]);
    return { rows: [{ id: 12 }] };
  };
  for (const invalid of [{cardId: -1}, {kind: "unknown"}, {kind: "comment", message: "  "}, {message: "x".repeat(2001)}]) {
    assert.equal((await boardRequest(client, account, false, { ...post, ...invalid })).status, 400);
  }
  assert.equal((await boardRequest(client, account, false, post)).status, 200);
  assert.equal(writes, 1);
});

test("reply deletion respects the card, author and server-side role", async () => {
  for (const manager of [false, true]) {
    const client = manager ? stub(null, true, "admin") : stub("developer");
    const query = client.query;
    client.query = async (sql, values) => {
      if (!sql.startsWith("DELETE FROM cf_card_replies")) return query(sql);
      assert.deepEqual(values, [22, 12, profile.id, manager]);
      return { rows: manager ? [{ id: 12 }] : [] };
    };
    const result = await boardRequest(client, account, false, {
      action: "remove_reply", cardId: 22, replyId: 12, manager: true,
    });
    assert.equal(result.status, manager ? 200 : 404);
  }
});

test("only managers can edit options or label team members", async () => {
  for (const client of [stub("tester"), stub("developer"), stub("contributor"), stub(null, true)]) {
    for (const action of ["add_option", "edit_option", "delete_option", "label_member"]) {
      assert.equal((await boardRequest(client, account, false, { action, manager: true })).status, 403);
    }
  }
  const admin = stub(null, true, "admin");
  const run = body => boardRequest(admin, account, false, body);
  const add = { action: "add_option", kind: "tag", color: "#88aced", name: "Mouse" };
  for (const invalid of [{ name: " " }, { color: "blue" }, { kind: "invalid" }, { kind: "role", name: "Admin" }]) {
    assert.equal((await run({ ...add, ...invalid })).status, 400);
  }
  const member = { action: "label_member", id: profile.id, version: 1, labels: [1, 2, 3] };
  for (const invalid of [{ id: "outsider" }, { labels: [4] }, { labels: [1, 1] }, { labels: [0] }]) {
    assert.equal((await run({ ...member, ...invalid })).status, 400);
  }
});

test("cards accept custom labels and group targets, and reject ambiguous or invalid assignments", async () => {
  const client = stub("tester");
  const run = body => boardRequest(client, account, false, body);
  const card = { action: "create", title: "Check controls", category: "Regression", priority: "Critical",
    status: "Backlog", targets: [1, 3] };
  for (const invalid of [{ assignee: profile.id }, { targets: [1,2] }, { targets: [4] }, { targets: [3,3] },
    { targets: [60] }, { targets: "1" }, { priority: "Regression" }, { category: "Critical" }]) {
    assert.equal((await run({ ...card, ...invalid })).status, 400);
  }
  const query = client.query;
  const targets = [];
  client.query = async (sql, params) => {
    if (sql.startsWith("SELECT")) return query(sql);
    if (sql.startsWith("INSERT INTO cf_cards")) return { rows: [{ id: 17 }] };
    if (sql.startsWith("INSERT INTO cf_card_targets")) targets.push(params);
    else assert.ok(["BEGIN", "COMMIT"].includes(sql));
  };
  for (const ids of [[1,3], [1], [3]]) assert.equal((await run({ ...card, targets: ids })).status, 200);
  assert.deepEqual(targets, [[17,[1,3]], [17,[1]], [17,[3]]]);
});

test("board managers can create and grant custom roles without granting administration", async () => {
  const add = { action: "add_option", kind: "role", name: "Sound designer", color: "#8fc2ff" };
  const grant = { action: "grant", role: add.name, username: "NewMember" };
  const participant = stub(add.name);
  assert.equal((await (await boardRequest(participant, account, false, null)).json()).manager, false);
  for (const action of [add, grant]) {
    assert.equal((await boardRequest(participant, account, false, action)).status, 403);
  }
  const client = stub(null, true, "admin");
  const query = client.query;
  let created, assigned;
  client.query = async (sql, args) => {
    if (sql.startsWith("INSERT INTO cf_board_options")) {
      created = args;
      return { rows: [{id: 6}] };
    }
    if (sql.startsWith("SELECT * FROM cf_board_options WHERE kind=")) {
      assert.match(sql, /kind='role'/);
      return { rows: [{ name: add.name, id: 6, kind: "role" }] };
    }
    if (sql.startsWith("SELECT p.email,p.id,p.board_role")) return { rows: [{email:"new@example.test"}] };
    if (sql.startsWith("UPDATE cf_profiles SET board_role")) {
      assigned = args;
      return {rows:[]};
    }
    return query(sql, args);
  };
  const run = body => boardRequest(client, account, false, body);
  for (const name of ["Owner","Wiki Editor","ADMIN"]) assert.equal((await run({...add, name})).status,400);
  assert.equal((await run(add)).status,200);
  assert.deepEqual(created,[add.kind,add.name,add.color]);
  assert.equal((await run({...grant,role:"Unknown"})).status,400);
  assert.equal((await run(grant)).status,200);
  assert.deepEqual(assigned,[add.name,"new@example.test"]);
});

function staffClient(actorRole, target = {}) {
  const client = stub(null, true, actorRole);
  const query = client.query;
  const roles = ["owner", "admin", "wiki_editor"].map((staff_role, index) =>
    ({ id: index + 1, version: 1, name: "Renamed " + index, staff_role, kind: "role" }));
  roles.push(...["Developer", "Tester"].map((name, i) => ({id: i + 4, name, kind: "role", staff_role: null})));
  const writes = [];
  client.query = async (sql, args) => {
    if (sql.startsWith("SELECT p.email,p.id,p.board_role")) {
      return { rows: [{ email: "other@example.test", id: "other", ...target }] };
    }
    if (sql.includes("FROM wiki_members") && target.staff) {
      const result = await query(sql, args);
      result.rows.push({email: "other@example.test", role: target.staff});
      return result;
    }
    if (sql.includes("FROM cf_board_options")) return { rows: roles };
    if (/^\s*(INSERT|UPDATE|DELETE)/.test(sql)) {
      writes.push({ sql, args });
      return { rows: [{ id: 1 }] };
    }
    return query(sql, args);
  };
  const actor = actorRole === "owner" ? { email: PRIMARY_EMAIL } : account;
  return { roles, writes, run: body => boardRequest(client, actor, false, body) };
}

test("renamed Owner stays protected and only the owner can edit its appearance", async () => {
  const { run, roles, writes } = staffClient("owner");
  const edit = { ...roles[0], action: "edit_option", name: "Studio lead", staff_role: null, color: "#aabbcc" };
  assert.equal((await run({ ...edit, action: "delete_option" })).status, 403);
  assert.equal((await run({ action: "grant", roleId: 1, role: roles[0].name, username: "Other" })).status, 403);
  assert.equal((await staffClient("admin").run(edit)).status, 403);
  assert.equal((await run(edit)).status, 200);
  assert.equal(writes.length, 1);
  assert.match(writes[0].sql, /^UPDATE cf_board_options SET name/);
});

test("staff grants use stored permissions, enforce hierarchy and record a wiki audit entry", async () => {
  const { run, roles, writes } = staffClient("admin");
  const grant = { action: "grant", username: "Other", role: roles[2].name, staff_role: "admin" };
  assert.equal((await run(grant)).status, 409);
  assert.equal((await run({ ...grant, roleId: 2, role: roles[1].name })).status, 403);
  assert.equal((await run({ action: "restore_staff_role", staffRole: "admin" })).status, 403);
  assert.equal(writes.length, 0);
  assert.equal((await run({ ...grant, roleId: 3 })).status, 200);
  assert.deepEqual(writes.find(w => w.sql.includes("INSERT INTO wiki_members")).args,
    ["other@example.test", "wiki_editor", account.email]);
  assert.ok(writes.some(w => w.sql.includes("INSERT INTO wiki_audit_log")));
  assert.deepEqual(writes.find(w => w.sql.includes("SET board_role")).args, [null, "other@example.test"]);
});

test("team roles coexist with staff permissions and share one board membership", async () => {
  const { run, writes } = staffClient("owner");
  const grant = { action: "set_roles", username: "@Other", roleIds: [5, 3, 4, 2], previousRoleIds: [] };
  assert.equal((await run(grant)).status, 200);
  assert.deepEqual(writes.find(w => w.sql.includes("INSERT INTO wiki_members")).args,
    ["other@example.test", "admin", PRIMARY_EMAIL]);
  assert.deepEqual(writes.find(w => w.sql.includes("SET board_role")).args, ["Developer", "other@example.test"]);
  assert.deepEqual(writes.find(w => w.sql.includes("INSERT INTO cf_member_labels")).args, ["other", [3,5]]);
});

test("multi-role edits protect owner, admin, labels and concurrent changes", async () => {
  const { run, writes } = staffClient("admin");
  const grant = { action: "set_roles", username: "Other", previousRoleIds: [] };
  for (const roleIds of [[1,4], [2,5]]) assert.equal((await run({ ...grant, roleIds })).status, 403);
  for (const roleIds of [[], [4,4], ["3"], [4,999], null]) assert.equal((await run({ ...grant, roleIds })).status, 400);
  assert.equal(writes.length, 0);
  const edit = { action: "set_roles", id: "other", roleIds: [4], previousRoleIds: [4,5] };
  const participant = stub("Developer");
  assert.equal((await boardRequest(participant, account, false, edit)).status, 403);
  const admin = staffClient("admin", { staff: "admin" });
  assert.equal((await admin.run({...edit, previousRoleIds: [2]})).status, 403);
  const owner = staffClient("owner", { board_role: "Developer", extra_roles: [5] });
  assert.equal((await owner.run({ ...edit, previousRoleIds: [4] })).status, 409);
  assert.equal((await owner.run({ action: "grant", username: "Other", role: "Tester" })).status, 409);
  assert.equal((await owner.run({ action: "revoke", id: "other", previousRoleIds: [5] })).status, 409);
  assert.equal(owner.writes.length, 0);
  assert.equal((await owner.run(edit)).status, 200);
  assert.deepEqual(owner.writes.find(w => w.sql.includes("DELETE FROM cf_member_labels")).args, ["other", [5]]);
});

test("unchecking Admin retains explicitly assigned Editor and regular roles", async () => {
  const { run, writes } = staffClient("owner", { board_role: "Tester", staff: "admin", extra_roles: [3] });
  assert.equal((await run({ action: "set_roles", id: "other", previousRoleIds: [5,3,2], roleIds: [3,5] })).status, 200);
  assert.deepEqual(writes.find(w => w.sql.includes("INSERT INTO wiki_members")).args,
    ["other@example.test", "wiki_editor", PRIMARY_EMAIL]);
  assert.deepEqual(writes.find(w => w.sql.includes("SET board_role")).args, ["Tester", "other@example.test"]);
});
