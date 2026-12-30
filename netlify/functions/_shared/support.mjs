import { createHash, randomBytes, randomUUID } from "node:crypto";
import { sendPush } from "./board-notifications.mjs";
import { json } from "./wiki-security.mjs";
import { usernameOf } from "./profiles.mjs";

const digest = code => createHash("sha256").update(code).digest("hex");
const validId = id => typeof id === "string" && /^[1-9]\d{0,18}$/.test(id);
const validMember = id => typeof id === "string" && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id);
const eligible = `p.username IS NOT NULL AND
  (p.board_role IS NOT NULL OR EXISTS (SELECT 1 FROM wiki_members w
    WHERE w.email=p.email AND w.role IN ('owner','admin','wiki_editor')))`;

export async function linkSupport(client, member, { action, code }) {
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
       ON CONFLICT (member_id) DO UPDATE SET moderator=EXCLUDED.moderator`, [member, rows[0].moderator]);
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
  const { rows } = await pool.query(
    `INSERT INTO cf_notifications(recipient,support_id,kind,detail)
     SELECT p.id,$2::uuid,'support','New moderator call'
     FROM cf_support_links l JOIN cf_profiles p ON p.id=l.member_id
     WHERE l.moderator=ANY($1::text[]) AND ${eligible}
     ON CONFLICT DO NOTHING RETURNING id`, [body.moderators, body.ticket]);
  if (rows.length) await push(pool, rows.map(row => row.id));
  return json({ ok: true });
}
