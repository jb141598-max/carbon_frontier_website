import { generateVAPIDKeys, generateRequestDetails } from "web-push";
import { json } from "./wiki-security.mjs";

const bad = message => json({ error: message }, 400);
const matches = (person, card) => card && (card.targets.length
  ? card.targets.every(id => person.labels.includes(id))
  : card.assignee === person.id);

export function cardEvents(members, actor, card, before, reply = false) {
  const events = [];
  const changes = [];
  if (before && before.status !== card.status) changes.push("Moved to " + card.status);
  if (before && before.priority !== card.priority) changes.push("Priority changed to " + card.priority);
  for (const m of members) {
    if (m.id === actor) continue;
    const assigned = matches(m, card);
    const add = (kind, detail) => events.push({ recipient: m.id, card_id: card.id, kind, detail });
    if (reply) {
      if (assigned || m.id === card.creator) add("reply", "New reply");
    } else if (assigned && !matches(m, before)) {
      add("assignment", "Assigned to you");
    } else if (assigned && changes.length) {
      add("change", changes.join(" · "));
    }
  }
  return events;
}

export const cardSnapshot = `SELECT c.id,c.status,c.priority,c.assignee,c.creator,
  ARRAY(SELECT option_id FROM cf_card_targets WHERE card_id=c.id) AS targets FROM cf_cards c`;

// Store the inbox event in the same transaction as the edit. Push only after commit.
export async function recordEvents(client, events, pending) {
  if (!events.length) return;
  const result = await client.query(
    `INSERT INTO cf_notifications(recipient,card_id,kind,detail)
     SELECT e.recipient,e.card_id,e.kind,e.detail
     FROM jsonb_to_recordset($1::jsonb) AS e(recipient uuid,card_id int,kind text,detail text)
     JOIN cf_profiles p ON p.id=e.recipient
     WHERE CASE e.kind WHEN 'assignment' THEN p.notify_assignments
       WHEN 'reply' THEN p.notify_replies ELSE p.notify_changes END
     RETURNING id`, [JSON.stringify(events)]
  );
  for (const row of result.rows) pending.push(row.id);
}

async function applicationKey(client) {
  const read = "SELECT public_key FROM cf_push_keys WHERE singleton";
  const existing = (await client.query(read)).rows[0];
  if (existing) return existing.public_key;
  const pair = generateVAPIDKeys();
  await client.query(
    "INSERT INTO cf_push_keys(public_key,private_key) VALUES ($1,$2) ON CONFLICT DO NOTHING",
    [pair.publicKey, pair.privateKey]
  );
  return (await client.query(read)).rows[0].public_key;
}

// Only contact known browser push services. Never follow redirects from an endpoint.
export function validEndpoint(endpoint) {
  if (typeof endpoint !== "string" || endpoint.length > 2048) return false;
  try {
    const u = new URL(endpoint);
    return u.protocol === "https:" && !u.username && !u.password && !u.port && !u.hash &&
      u.pathname.length > 1 && /^(?:fcm\.googleapis\.com|(?:[a-z0-9-]+\.)*push\.apple\.com|updates\.push\.services\.mozilla\.com|(?:[a-z0-9-]+\.)*notify\.windows\.com)$/.test(u.hostname);
  } catch { return false; }
}

export const notificationActions = new Set(["inbox", "mark_read", "preferences", "push_config", "test_push", "subscribe", "unsubscribe"]);

export async function notificationRequest(client, profile, body) {
  const { action, endpoint, id } = body;
  const me = profile.id;
  if (action === "inbox") {
    const { rows } = await client.query(
      `SELECT n.id,n.kind,n.card_id,n.detail,n.created_at,n.is_read,c.title FROM cf_notifications n
       LEFT JOIN cf_cards c ON c.id=n.card_id WHERE n.recipient=$1 ORDER BY n.id DESC LIMIT 50`, [me]
    );
    return json({ items: rows, assignments: profile.notify_assignments,
      replies: profile.notify_replies, changes: profile.notify_changes });
  }
  if (action === "mark_read") {
    if (!Number.isInteger(id) || id <= 0 || id > 2147483647) return bad("Choose a notification.");
    await client.query(
      `UPDATE cf_notifications SET is_read=TRUE WHERE recipient=$1 AND NOT is_read AND
       (id=$2 OR ($3::boolean AND id<$2))`, [me, id, body.all === true]
    );
    return json({ ok: true });
  }
  if (action === "preferences") {
    const values = [body.assignments, body.replies, body.changes];
    if (!values.every(v => typeof v === "boolean")) return bad("Choose your notification settings.");
    await client.query(
      "UPDATE cf_profiles SET notify_assignments=$1,notify_replies=$2,notify_changes=$3 WHERE id=$4",
      [...values, me]
    );
    return json({ ok: true });
  }
  if (action === "push_config") {
    const active = endpoint && (await client.query(
      "SELECT 1 FROM cf_push_devices WHERE member_id=$1 AND endpoint=$2", [me,endpoint]
    )).rows.length;
    return json({ publicKey: await applicationKey(client), active: Boolean(active) });
  }
  if (action === "test_push") {
    if (!validEndpoint(endpoint)) return bad("Turn on notifications for this device first.");
    // Claim one test for this account and device, even if several tabs are open.
    const { rows: [device] } = await client.query(
      `UPDATE cf_push_devices d SET last_test_at=NOW() FROM cf_push_keys k
       WHERE d.member_id=$1 AND d.endpoint=$2
         AND (d.last_test_at IS NULL OR d.last_test_at < NOW() - INTERVAL '10 seconds')
       RETURNING d.endpoint,d.p256dh,d.auth,k.public_key,k.private_key`, [me,endpoint]
    );
    if (!device) {
      const active = (await client.query(
        "SELECT 1 FROM cf_push_devices WHERE member_id=$1 AND endpoint=$2", [me,endpoint]
      )).rows.length;
      if (active) return json({ error: "Wait 10 seconds between tests." }, 429);
    } else {
      const testId = typeof body.testId === "string" && /^[0-9a-f-]{36}$/i.test(body.testId) ? body.testId : undefined;
      const status = await sendPush(client, device, { kind: "test", testId });
      if (status === "accepted") return json({ ok: true });
      if (status !== "expired") return json({ error: "Couldn’t send the test. Try again in a moment." }, 502);
    }
    return json({ error: "This device is no longer registered. Turn notifications on again." }, 410);
  }
  if (action === "unsubscribe") {
    await client.query("DELETE FROM cf_push_devices WHERE endpoint=$1 AND member_id=$2", [endpoint, me]);
    return json({ ok: true });
  }
  const { p256dh, auth } = body.keys || {};
  if (!validEndpoint(endpoint) || typeof p256dh !== "string" || !/^B[A-Za-z0-9_-]{86}$/.test(p256dh) ||
      typeof auth !== "string" || !/^[A-Za-z0-9_-]{22}$/.test(auth)) {
    return bad("Unsupported push service or invalid device. Try another browser.");
  }
  await client.query(
    `INSERT INTO cf_push_devices(endpoint,member_id,p256dh,auth) VALUES ($1,$2,$3,$4)
     ON CONFLICT(endpoint) DO UPDATE SET member_id=$2,p256dh=$3,auth=$4,registered_at=NOW()`,
    [endpoint,me,p256dh,auth]
  );
  return json({ ok: true });
}

export async function deliverPush(pool, ids) {
  if (!ids.length) return;
  const { rows } = await pool.query(
    `SELECT d.*, k.public_key,k.private_key,count(*)::int AS total,max(n.id) AS notice,
       max(n.card_id) AS card,max(n.kind) AS kind
     FROM cf_notifications n JOIN cf_push_devices d ON d.member_id=n.recipient
     CROSS JOIN cf_push_keys k WHERE n.id=ANY($1::int[]) AND NOT n.is_read
     GROUP BY d.endpoint,k.singleton`, [ids]
  );
  await Promise.all(rows.map(device => {
    const { total, notice, card, kind } = device;
    // Keep private titles and replies off lock screens.
    return sendPush(pool, device, total > 1 ? { total, notice } : { notice, card, kind });
  }));
}

export async function sendPush(db, device, payload) {
  const { endpoint, p256dh, auth } = device;
  if (!validEndpoint(endpoint)) return "failed";
  try {
    const { headers, body } = generateRequestDetails({ endpoint, keys: { p256dh, auth } }, JSON.stringify(payload), {
      TTL: ["test", "support"].includes(payload.kind) ? 60 : 3600,
      vapidDetails: { subject: "https://carbonfrontier.net",
        publicKey: device.public_key, privateKey: device.private_key }
    });
    const response = await fetch(endpoint, { method: "POST", headers, body,
      redirect: "error", signal: AbortSignal.timeout(4000) });
    await response.body?.cancel();
    if (response.ok) return "accepted";
    if ([404,410].includes(response.status)) {
      await db.query("DELETE FROM cf_push_devices WHERE endpoint=$1 AND auth=$2", [endpoint,auth]);
      return "expired";
    }
    console.warn("Board push rejected", response.status);
  } catch { console.warn("Board push delivery failed"); }
  return "failed";
}
