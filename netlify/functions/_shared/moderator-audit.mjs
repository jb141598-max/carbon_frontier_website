import { json } from "./wiki-security.mjs";
import { randomUUID } from "node:crypto";

const id = v => typeof v === "string" && /^[1-9]\d{0,18}$/.test(v);
const uuid = v => typeof v === "string" && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(v);
const username = v => typeof v === "string" && /^[a-zA-Z0-9_]{1,32}$/.test(v);
const kinds = ["command", "chat", "support", "staff", "session"];
const fields = {
  id: uuid, at: Number.isSafeInteger, actor: id, name: username, target: id, targetName: username,
  owner: id, session: uuid, ticket: uuid, place: id,
  kind: v => kinds.includes(v),
  role: v => ["Moderator","Tester","Owner","Caller","Admin","Staff"].includes(v),
  action: v => typeof v === "string" && /^[A-Za-z][A-Za-z0-9_ ]{0,47}$/.test(v),
  state: v => ["recorded","ran","failed","invalid","denied","unavailable","applied","requested"].includes(v),
  issue: v => ["Vehicle","Factory","Progress","Conduct","Other"].includes(v),
  channel: v => ["General","Announcement"].includes(v),
  message: v => typeof v === "string" && v.length <= 800 && !v.includes("\0"),
  amount: Number.isFinite, moneyBefore: Number.isFinite, moneyAfter: Number.isFinite,
  lpBefore: Number.isFinite, lpAfter: Number.isFinite,
  argument: v => typeof v === "string" && /^[a-zA-Z0-9_ .+-]{1,80}$/.test(v),
  chatReady: v => typeof v === "boolean"
};

function valid(e) {
  return e && Object.hasOwn(e,"id") && e.actor && e.kind && e.action && e.role && e.state &&
    e.at >= Date.now()-86400000 && e.at <= Date.now()+120000 &&
    Object.entries(e).every(([k,v]) => Object.hasOwn(fields,k) && fields[k](v)) &&
    (e.message === undefined || (e.kind === "chat" && e.channel && e.state === "recorded")) &&
    (e.moneyBefore === undefined) === (e.moneyAfter === undefined) &&
    (e.lpBefore === undefined) === (e.lpAfter === undefined);
}

// The signed game endpoint can append, but never query or update existing records.
export async function appendAudit(db, events) {
  if (!Array.isArray(events) || !events.length || events.length > 40 || !events.every(valid))
    return json({error:"Invalid audit batch."},400);
  await db.query(
    `WITH expired AS (DELETE FROM cf_moderator_audit WHERE occurred_at < NOW()-INTERVAL '30 days')
     INSERT INTO cf_moderator_audit(event_id,occurred_at,event)
     SELECT (item->>'id')::uuid,to_timestamp((item->>'at')::double precision/1000),item
     FROM jsonb_array_elements($1::jsonb) item ON CONFLICT(event_id) DO NOTHING`,
    [JSON.stringify(events)]);
  return json({ok:true});
}

export async function auditDuty(client, moderator, onDuty) {
  await appendAudit(client,[{id:randomUUID(), at:Date.now(), actor:moderator, kind:"staff",
    role:"Moderator", action:onDuty ? "On duty web" : "Off duty web", state:"recorded"}]);
}

export async function readAudit(client, viewer, body) {
  if (!viewer.canManageAdmins) return json({error:"Only the owner can view the audit log."},403);
  const {kind="all", search="", cursor=null, days=30} = body;
  if (!["all","money","lp",...kinds].includes(kind) || typeof search !== "string" || search.length>100 ||
      ![1,7,30].includes(days) || (cursor!==null && (!Number.isSafeInteger(cursor.at) ||
      !id(cursor.seq) || cursor.seq.length>18 || cursor.at<0 || cursor.at>Date.now()+120000)))
    return json({error:"Invalid audit filters."},400);
  const params=[days,search.trim().toLowerCase().replace(/^@/,""),cursor?.at ?? null,cursor?.seq ?? null];
  const condition = kind==="all" ? "TRUE" : kind==="money" ? "(event ? 'moneyBefore' OR event->>'action' IN ('setmoney','addmoney','subtractmoney'))" :
    kind==="lp" ? "(event ? 'lpBefore' OR event->>'action' IN ('setlp','addlp','subtractlp'))" :
    "event->>'kind'=$"+params.push(kind);
  const {rows} = await client.query(
    `WITH expired AS (DELETE FROM cf_moderator_audit WHERE occurred_at < NOW()-INTERVAL '30 days')
     SELECT seq::text AS sequence,event FROM cf_moderator_audit
     WHERE occurred_at >= NOW()-$1::int*INTERVAL '1 day' AND ${condition}
       AND CASE WHEN $2 LIKE 'actor:%' THEN event->>'actor'=substr($2,7)
         ELSE ($2='' OR strpos(lower(concat_ws(' ',event->>'name',event->>'actor',event->>'target',
         event->>'targetName',event->>'owner',event->>'action',event->>'ticket',event->>'session',
         event->>'argument',event->>'message',event->>'issue',event->>'role')), $2)>0) END
       AND ($3::bigint IS NULL OR (occurred_at,seq)<(to_timestamp($3::double precision/1000),$4::bigint))
     ORDER BY occurred_at DESC,seq DESC LIMIT 51`,params);
  const page=rows.slice(0,50), last=page.at(-1);
  return json({events:page.map(r=>r.event), cursor:rows.length>50?{at:last.event.at,seq:last.sequence}:null});
}
