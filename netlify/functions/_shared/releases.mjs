import { createHmac, randomUUID } from "node:crypto";
import { json, getEnvironmentValue } from "./wiki-security.mjs";

import {ImportError,latestPublished,partSize,maxSize} from "./release-sources.mjs";
import {wakeClock} from "./release-wakeup.mjs";
import {heartbeat,watchRelease} from "./release-status.mjs";

export const places = {world:"73409814018903",menu:"81191898958807"};
export {partSize};
export const publishingKey = () => getEnvironmentValue("CF_ROBLOX_PUBLISH_KEY").trim();
export const readingKey = () => getEnvironmentValue("CF_ROBLOX_READ_KEY").trim() || publishingKey();
export const sign=revision=>createHmac("sha256",publishingKey()).update("release-worker:"+revision).digest("hex");
export async function dispatch(revision) {
  const r=await fetch("https://carbonfrontier.net/.netlify/functions/release-worker-background",{
    method:"POST",redirect:"error",headers:{"content-type":"application/json"},signal:AbortSignal.timeout(3500),
    body:JSON.stringify({revision,signature:sign(revision)})});
  if(!r.ok) throw Error("Could not dispatch release worker");
}
const digest = s => typeof s==="string" && /^[0-9a-f]{64}$/.test(s);
const version = v => Number.isSafeInteger(v) && v>0 && v<=2147483647;
const validTime = (v,now) => Number.isSafeInteger(v) && v>now && v<=now+366*86400;
const conflict = () => json({error:"Release changed. Refresh before trying again."},409);
const invalid = error => json({error},400);
const seconds = () => Math.floor(Date.now()/1000);
export function validFile(f) {
  return f && Number.isInteger(f.size) && f.size>32 && f.size<=maxSize &&
    typeof f.name==="string" && /^[^/\\\x00-\x1f]{1,144}\.rbxlx?$/i.test(f.name) &&
    digest(f.sha) && Array.isArray(f.parts) && f.parts.length===Math.ceil(f.size/partSize) && f.parts.every(digest);
}

export async function current(db) {
  return (await db.query("SELECT revision,state FROM cf_release_control WHERE id=1")).rows[0];
}
// Single atomic compare-and-swap with a matching audit snapshot, including job progress.
export async function save(db, revision, state, action, actor=null) {
  return (await db.query(
    `WITH changed AS (
       UPDATE cf_release_control SET revision=revision+1,
         state=($2::jsonb - 'emergency') || CASE WHEN state ? 'emergency'
           THEN jsonb_build_object('emergency', state->'emergency') ELSE '{}'::jsonb END
       WHERE id=1 AND revision=$1 RETURNING revision,state
     ) INSERT INTO cf_release_history(revision,state,action,actor)
       SELECT revision,state,$3,$4::uuid FROM changed RETURNING revision`,
    [revision,JSON.stringify(state),action,actor])).rows[0]?.revision;
}
// An emergency must work mid-publish without invalidating the worker's revision.
// Both writers lock the same row. The publisher preserves the newest incident,
// while this operation replaces only the incident and its short owner audit trail.
const reasons=["general","saving","servers","bug","update"];
async function setEmergency(db,profile,b,state,now) {
  const previous=state.emergency || {revision:0,active:false};
  if(b.emergencyRevision!==previous.revision) return conflict();
  if(typeof b.active!=="boolean" || (!b.active && !previous.active))
    return invalid("Choose whether to start or end maintenance.");
  const reason=b.active?b.reason:"general";
  if(!reasons.includes(reason) || (b.active && ![0,5,10,15,30,60,120].includes(b.minutes)))
    return invalid("Choose a maintenance message and estimate.");
  const until=b.active && b.minutes ? now+b.minutes*60 : 0;
  const action=b.active?(previous.active?"Notice updated":"Maintenance started"):"Maintenance ended";
  const incident={active:b.active,revision:previous.revision+1,reason,until,
    since:b.active?(previous.since||now):0,
    history:[{actor:profile.id,at:now,action,reason,until},...(previous.history||[])].slice(0,25)};
  const {rows}=await db.query(`UPDATE cf_release_control
    SET state=jsonb_set(state,'{emergency}',$1::jsonb)
    WHERE id=1 AND coalesce((state#>>'{emergency,revision}')::integer,0)=$2
    RETURNING revision`,[JSON.stringify(incident),previous.revision]);
  return rows.length ? json({ok:true,emergencyRevision:incident.revision}) : conflict();
}
export function publicState({revision,state},now=seconds()) {
  // A pending or failed import must never trigger a player countdown or hold.
  const p=["scheduled","publishing","failed"].includes(state.plan?.phase) ? state.plan : null;
  const at=p?.at || 0;
  const incident=state.emergency;
  return {ok:true,revision,at, gate:incident?.active?"maintenance":state.gate, minimum:state.minimum,
    emergencyRevision:incident?.revision||0,
    reason:incident?.active?incident.reason:"general", estimate:incident?.active?incident.until:0,
    phase:p?.phase || "idle", restart:p?.restart===true, now,
    message:p?.notice || "update", release:p?.id || "", drainBefore:state.drainBefore || 0};
}
export async function releaseReport(db,b,openStore) {
  // Staging menus can also enter production worlds. Gate only that destination.
  const staging=b.place==="116720661110641";
  if (!staging && (!Object.values(places).includes(b.place) || !version(b.version) ||
      typeof b.session!=="string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(b.session) ||
      !Number.isInteger(b.players) || b.players<0 || b.players>2000 ||
      !["ready","saving","blocked","moving","loading","paused"].includes(b.status)))
    return invalid("Invalid release heartbeat.");
  const now=seconds();
  const read=async()=>{
    const row=await current(db);
    return {status:publicState(row,now),phase:row.state.plan?.phase};
  };
  const report=async()=>{
    if(staging) return;
    await db.query(`WITH expired AS (DELETE FROM cf_release_servers WHERE seen<now()-interval '10 minutes' AND session<>$1)
    INSERT INTO cf_release_servers(session,place,version,status,players) VALUES($1,$2,$3,$4,$5)
    ON CONFLICT(session) DO UPDATE SET seen=now(),players=$5,status=$4`,
      [b.session,b.place,b.version,b.status,b.players]);
  };
  return json(await heartbeat(read,report,now,openStore));
}

// The dashboard is the sole entry point for owner actions, including
// cancel, postpone and emergency notices. Never leave a stale open gate.
export async function dashboardRelease(db,viewer,profile,b,watch=watchRelease) {
  if(viewer.canManageAdmins!==true) return json({error:"Owner access required."},403);
  try {
    await watch(seconds());
  } catch {
    if(b.op!=="read")
      return json({error:"Could not refresh the Roblox release status. No change was saved. Please retry."},503);
  }
  return ownerRelease(db,viewer,profile,b);
}

export async function ownerRelease(db,viewer,profile,b,wake=wakeClock) {
  if (viewer.canManageAdmins!==true) return json({error:"Owner access required."},403);
  const {revision,state}=await current(db);
  const p=state.plan, now=seconds(), op=b.op;
  if(op==="emergency") return setEmergency(db,profile,b,state,now);
  if(op==="read") {
    const {rows:history}=await db.query(`SELECT revision,action,occurred_at,
      coalesce(nullif(state->'plan','null'::jsonb),nullif(state->'live','null'::jsonb)) - 'files' AS info
      FROM cf_release_history ORDER BY revision DESC LIMIT 35`);
    const {rows:servers}=await db.query(`SELECT place,version,status,count(*)::int AS servers,sum(players)::int AS players
      FROM cf_release_servers WHERE seen>now()-interval '75 seconds'
      GROUP BY place,version,status ORDER BY place,version DESC`);
    return json({revision,state,servers,history,now,configured:!!publishingKey()});
  }
  if(b.revision!==revision) return conflict();
  const running=p?.phase==="publishing";
  if(running && now-p.started<960) return json({error:"Publishing is in progress. Wait for Roblox to respond."},409);
  let action=op;
  if(op==="schedule" || op==="rollback") {
    if(p) return conflict();
    if(!publishingKey()) return invalid("Configure the server publishing key first.");
    if(!validTime(b.at,now)) return invalid("Choose a future time within one year.");
    const previous=op==="rollback" ? state.previous : null;
    if(op==="rollback" && !previous) return invalid("No previous release files available.");
    const pull=op==="schedule" && b.sources!==undefined;
    if(b.latestAtLaunch!==undefined && (!pull || typeof b.latestAtLaunch!=="boolean"))
      return invalid("Only Roblox test places support refreshing at launch.");
    if(pull && b.files!==undefined) return invalid("Choose either published versions or local uploads.");
    const files=pull ? {} : previous?.files || b.files;
    if(!pull && (!files || !Object.keys(files).length || !Object.keys(files).every(k=>Object.hasOwn(places,k) && validFile(files[k]))))
      return invalid("Choose at least one valid place file.");
    const name=previous?.name || b.name, label=previous?.version || b.version;
    if(typeof name!=="string" || !name.trim() || name.length>80 || typeof label!=="string" ||
       !/^[\w. +-]{1,32}$/.test(label) || !label.trim()) return invalid("Enter a release name and version.");
    if(b.approved!==true || !["update","maintenance","launch"].includes(b.notice) || typeof b.restart!=="boolean")
      return invalid("Review the files and approve the release.");
    state.plan={id:randomUUID(),name:name.trim(),version:label.trim(),files,at:b.at,phase:"scheduled",
      restart:b.restart,notice:b.notice,results:{},rollback:!!previous};
    if(pull) {
      try {
        state.plan.sources=await latestPublished(b.sources,readingKey());
      } catch(error) {
        return invalid(error instanceof ImportError ? error.message : "Could not verify published versions with Roblox. Try again.");
      }
      if(b.at<=seconds()) return invalid("Choose a later release time.");
      state.plan.latestAtLaunch=b.latestAtLaunch===true;
      state.plan.phase="importing";
      action="queued import";
    }
  } else if(op==="sourceMode") {
    if(p?.phase!=="scheduled" || now>=p.at || p.rollback || !p.sources || p.resolvedAt) return conflict();
    if(b.approved!==true || typeof b.latestAtLaunch!=="boolean") return invalid("Confirm the release source.");
    p.latestAtLaunch=b.latestAtLaunch;
    action=p.latestAtLaunch?"use latest at launch":"pin scheduled versions";
  } else if(op==="postpone" || op==="now" || op==="cancel") {
    if(p?.resolvedAt) return conflict();
    if(!p || (p.phase!=="scheduled" && !(op==="cancel" && ["importing","import_failed"].includes(p.phase)))) return conflict();
    if(op==="postpone" && (!validTime(b.at,now) || b.at<=p.at)) return invalid("Choose a later time.");
    if(op==="cancel") state.plan=null;
    else p.at=op==="now" ? now : b.at;
  } else if(["open","pause"].includes(op)) {
    if(state.emergency?.active) return invalid("End emergency maintenance first.");
    if(p && ["publishing","failed"].includes(p.phase)) return invalid("Resolve the pending publication first.");
    if(p?.phase==="importing") delete p.importStarted;
    state.gate=op;
  } else if(op==="resolve" && (running || p?.phase==="failed")) {
    if(!b.reviewed) return invalid("Verify both public places before reopening.");
    for(const [k,value] of Object.entries(p.results)) state.minimum[k]=value;
    state.plan=null;
    // Manual repair can invalidate known rollback files.
    state.previous=null;
    state.live=null;
    state.gate="pause";
  } else return invalid("Unknown release operation.");
  // Cancellation and postponement can leave an early SQL check, which is safe.
  // Never accept an earlier deadline while the clock might sleep through it.
  if(["schedule","rollback","now"].includes(op)) {
    try { await wake(); }
    catch { return json({error:"Could not wake the release clock. No change was saved. Please retry."},503); }
  }
  const next=await save(db,revision,state,action,profile.id);
  // The minute clock retries missed dispatches. A canceled revision cannot arm a release.
  if(next && state.plan?.phase==="importing") await dispatch(next).catch(()=>{});
  return next ? json({ok:true,revision:next}) : conflict();
}
