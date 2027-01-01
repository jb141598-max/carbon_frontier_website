import { createHash, randomBytes, randomUUID } from "node:crypto";
import { sendPush } from "./board-notifications.mjs";
import { json } from "./wiki-security.mjs";
import { usernameOf } from "./profiles.mjs";
import { auditDuty } from "./moderator-audit.mjs";

const digest = code => createHash("sha256").update(code).digest("hex");
const validId = id => typeof id === "string" && /^[1-9]\d{0,18}$/.test(id);
const validMember = id => typeof id === "string" && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id);
const eligible = `p.username IS NOT NULL AND
  (p.board_role IS NOT NULL OR EXISTS (SELECT 1 FROM wiki_members w
    WHERE w.email=p.email AND w.role IN ('owner','admin','wiki_editor')))`;

const issues = new Map([
  ["Vehicle","Vehicle or AI driver stuck"], ["Factory","Factory or machine issue"],
  ["Progress","Missing items or progress"], ["Conduct","Player misconduct"], ["Other","Other technical issue"]
]);
const now = () => Math.floor(Date.now()/1000);
const shift = 2 * 60 * 60;

async function supportMenu(client, member, { action, onDuty }) {
  if (action === "support_duty" && typeof onDuty !== "boolean") return json({ error:"Choose a duty status." },400);
  const { rows:[link] } = action === "support_duty"
    ? await client.query("UPDATE cf_support_links SET duty_until=$2 WHERE member_id=$1 RETURNING duty_until,moderator",
        [member, onDuty ? now()+shift : 0])
    : await client.query("SELECT duty_until,moderator FROM cf_support_links WHERE member_id=$1", [member]);
  if (!link) return json({ linked:false });
  if (action === "support_duty") {
    await auditDuty(client,link.moderator,onDuty).catch(() => console.warn("Could not record moderator duty change."));
  }
  if (action === "support_test") {
    const { test, accepted } = await testAlerts(client, { moderator:link.moderator, member }, sendPush);
    return json({ linked:test !== "changed", test, accepted });
  }
  const remaining = Math.max(0, Number(link.duty_until)-now());
  const result = { linked:true, remaining, calls:[] };
  if (remaining) {
    // A live lease and a game-authorized notification are both required.
    const { rows } = await client.query(
      `SELECT q.ticket,q.issue,FLOOR(EXTRACT(EPOCH FROM NOW()-q.started_at))::int AS age
       FROM cf_support_queue q JOIN cf_notifications n ON n.support_id=q.ticket
       JOIN cf_support_links l ON l.member_id=n.recipient
       WHERE n.recipient=$1 AND l.moderator=$2 AND l.member_id=ANY(q.audience) AND l.duty_until>EXTRACT(EPOCH FROM NOW())
         AND NOT q.closed AND q.issue IS NOT NULL AND q.refreshed_at>NOW()-INTERVAL '35 seconds'
         AND q.started_at>NOW()-INTERVAL '10 minutes' ORDER BY q.started_at LIMIT 100`, [member,link.moderator]);
    result.calls = rows.map(row => ({ ticket:row.ticket, issue:issues.get(row.issue), age:Math.max(0,row.age) }));
  }
  return json(result);
}

export async function linkSupport(client, member, body) {
  const { action, code } = body;
  if (["support_menu","support_duty","support_test"].includes(action)) return supportMenu(client, member, body);
  if (action === "support_unlink") {
    await client.query(
      `WITH removed AS (DELETE FROM cf_support_links WHERE member_id=$1 RETURNING moderator)
       DELETE FROM cf_support_codes WHERE moderator IN (SELECT moderator FROM removed)`, [member]);
    return json({ linked: false });
  }
  if (action === "support_status") {
    const result = await client.query("SELECT 1 FROM cf_support_links WHERE member_id=$1", [member]);
    return json({ linked: !!result.rows.length });
  }
  const invalid = () => json({ error: "Invalid or expired code. Get a new code in Support calls." }, 400);
  if (typeof code !== "string" || !/^[a-f0-9]{12}$/i.test(code)) return invalid();
  // A code proves access to the current moderator account. Consume it and
  // transfer its single notification destination in one transaction.
  await client.query("BEGIN");
  try {
    const { rows } = await client.query(
      "DELETE FROM cf_support_codes WHERE digest=$1 AND expires_at>NOW() RETURNING moderator",
      [digest(code.toUpperCase())]);
    if (!rows.length) {
      await client.query("ROLLBACK");
      return invalid();
    }
    await client.query("DELETE FROM cf_support_links WHERE moderator=$1", [rows[0].moderator]);
    await client.query(
      `INSERT INTO cf_support_links(member_id,moderator) VALUES ($1,$2)
       ON CONFLICT (member_id) DO UPDATE SET moderator=EXCLUDED.moderator,duty_until=NULL`, [member, rows[0].moderator]);
    await client.query("COMMIT");
    return json({ linked: true });
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

// Called only through the authenticated Roblox server endpoint. The member
// reference stays on the server so a stale button cannot unlink another profile.
async function moderatorLink(pool, moderator) {
  const { rows } = await pool.query(
    `SELECT l.member_id,p.username FROM cf_support_links l
     JOIN cf_profiles p ON p.id=l.member_id WHERE l.moderator=$1`, [moderator]);
  if (!rows.length) return { ok:true, linked:false };
  return { ok:true, linked:true, member:rows[0].member_id, username:usernameOf(rows[0].username) };
}

// Claim the same per-device cooldown as the board's own test. A changed
// link must never redirect a test to a different account.
async function testAlerts(pool, { moderator, member }, send) {
  const { rows } = await pool.query(
    `WITH account AS (
       SELECT l.member_id,p.username,(${eligible}) AS allowed,
         EXISTS (SELECT 1 FROM cf_push_devices d WHERE d.member_id=l.member_id) AS registered
       FROM cf_support_links l JOIN cf_profiles p ON p.id=l.member_id
       WHERE l.moderator=$1 AND l.member_id=$2::uuid
     ), claimed AS (
       UPDATE cf_push_devices d SET last_test_at=NOW() FROM account a CROSS JOIN cf_push_keys k
       WHERE a.allowed AND d.member_id=a.member_id
         AND (d.last_test_at IS NULL OR d.last_test_at < NOW() - INTERVAL '10 seconds')
       RETURNING d.endpoint,d.p256dh,d.auth,k.public_key,k.private_key
     )
     SELECT a.*,c.* FROM account a LEFT JOIN claimed c ON TRUE`, [moderator, member]);
  if (!rows.length) return { ...await moderatorLink(pool, moderator), test:"changed" };
  const account = rows[0];
  const link = { ok:true, linked:true, member, username:usernameOf(account.username) };
  if (!account.allowed) return { ...link, test:"ineligible" };
  if (!account.registered) return { ...link, test:"disabled" };
  if (!account.endpoint) return { ...link, test:"cooldown" };
  const payload = { kind:"test", supportTest:true, testId:randomUUID() };
  const results = await Promise.all(rows.map(device => send(pool, device, payload)));
  const accepted = results.filter(status => status === "accepted").length;
  if (!accepted) return { ...link, test:results.includes("failed") ? "failed" : "disabled" };
  return { ...link, test:accepted === results.length ? "sent" : "partial", accepted };
}

export async function receiveSupport(pool, body, push, send = sendPush) {
  if (body?.action === "revoke" && validId(body.moderator)) {
    await pool.query(`WITH removed AS (DELETE FROM cf_support_links WHERE moderator=$1)
      DELETE FROM cf_support_codes WHERE moderator=$1`, [body.moderator]);
    return json({ok:true});
  }
  if (body?.action === "shift" && validId(body.moderator) && typeof body.write === "boolean" &&
      Number.isSafeInteger(body.untilTime) && body.untilTime>=0 && body.untilTime<=now()+shift+30) {
    // An ordinary sync should not attempt a write on an initialized link.
    const read = async () => (await pool.query(
      "SELECT duty_until FROM cf_support_links WHERE moderator=$1", [body.moderator])).rows[0];
    let link = body.write ? null : await read();
    if (body.write || link?.duty_until === null) {
      const {rows} = await pool.query(
        `UPDATE cf_support_links SET duty_until=$2 WHERE moderator=$1 AND ($3 OR duty_until IS NULL)
         RETURNING duty_until`, [body.moderator,body.untilTime,body.write]);
      // A simultaneous dashboard edit can win the initial sync.
      link = rows[0] || await read();
    }
    return json({ ok:true, untilTime:link ? Number(link.duty_until) : body.untilTime });
  }
  if (body?.action === "shifts") {
    const { rows } = await pool.query(
      `SELECT l.moderator,l.duty_until FROM cf_support_links l JOIN cf_profiles p ON p.id=l.member_id
       WHERE l.duty_until IS NOT NULL AND ${eligible}`);
    return json({ok:true, shifts:rows.map(r => ({ moderator:r.moderator, untilTime:Number(r.duty_until) }))});
  }
  if (body?.action === "close" && validMember(body.ticket)) {
    // Keep a tombstone so a delayed heartbeat cannot revive a canceled request.
    await pool.query(`INSERT INTO cf_support_queue(ticket,started_at,closed) VALUES ($1,NOW(),TRUE)
      ON CONFLICT(ticket) DO UPDATE SET closed=TRUE,refreshed_at=NOW()`, [body.ticket]);
    return json({ok:true});
  }
  if (body?.action === "pause" && validMember(body.ticket)) {
    await pool.query("UPDATE cf_support_queue SET issue=NULL WHERE ticket=$1", [body.ticket]);
    return json({ok:true});
  }
  if (body?.action === "status" && validId(body.moderator)) {
    return json(await moderatorLink(pool, body.moderator));
  }
  if (body?.action === "test" && validId(body.moderator) && validMember(body.member)) {
    return json(await testAlerts(pool, body, send));
  }
  if (body?.action === "unlink" && validId(body.moderator) && validMember(body.member)) {
    await pool.query(
      `WITH removed AS (
         DELETE FROM cf_support_links WHERE moderator=$1 AND member_id=$2::uuid RETURNING moderator
       ) DELETE FROM cf_support_codes WHERE moderator IN (SELECT moderator FROM removed)`,
      [body.moderator, body.member]);
    return json(await moderatorLink(pool, body.moderator));
  }
  if (body?.action === "pair" && validId(body.moderator)) {
    const existing = await moderatorLink(pool, body.moderator);
    if (existing.linked) return json(existing);
    const code = randomBytes(6).toString("hex").toUpperCase();
    await pool.query(
      `INSERT INTO cf_support_codes(moderator,digest,expires_at) VALUES ($1,$2,NOW()+INTERVAL '5 minutes')
       ON CONFLICT (moderator) DO UPDATE SET digest=EXCLUDED.digest,expires_at=EXCLUDED.expires_at`,
      [body.moderator, digest(code)]);
    return json({ ok: true, code });
  }
  if (body?.action !== "notify" || typeof body.ticket !== "string" ||
      !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(body.ticket) ||
      !Array.isArray(body.moderators) || body.moderators.length > 100 || !body.moderators.every(validId)) {
    return json({ error: "Invalid support event" }, 400);
  }
  if (body.issue !== undefined) {
    if (!issues.has(body.issue) || !Number.isSafeInteger(body.created) ||
        body.created>now()+30 || body.created<=now()-600) return json({error:"Invalid call"},400);
    const live = await pool.query(
      `WITH stale AS (DELETE FROM cf_support_queue WHERE refreshed_at<NOW()-INTERVAL '20 minutes')
       INSERT INTO cf_support_queue(ticket,issue,started_at,audience)
       VALUES ($1,$2,to_timestamp($3),ARRAY(SELECT member_id FROM cf_support_links WHERE moderator=ANY($4::text[])))
       ON CONFLICT(ticket) DO UPDATE SET issue=EXCLUDED.issue,refreshed_at=NOW(),audience=EXCLUDED.audience
       WHERE NOT cf_support_queue.closed RETURNING ticket`, [body.ticket,body.issue,body.created,body.moderators]);
    if (!live.rows.length) return json({ok:true});
  }
  const { rows } = await pool.query(
    `INSERT INTO cf_notifications(recipient,support_id,kind,detail)
     SELECT p.id,$2::uuid,'support','New moderator call'
     FROM cf_support_links l JOIN cf_profiles p ON p.id=l.member_id
     WHERE l.moderator=ANY($1::text[]) AND ${eligible}
       AND (l.duty_until IS NULL OR l.duty_until>EXTRACT(EPOCH FROM NOW()))
       AND NOT EXISTS (SELECT 1 FROM cf_support_queue WHERE ticket=$2::uuid AND closed)
     ON CONFLICT DO NOTHING RETURNING id`, [body.moderators, body.ticket]);
  if (rows.length) await push(pool, rows.map(row => row.id));
  return json({ ok: true });
}
