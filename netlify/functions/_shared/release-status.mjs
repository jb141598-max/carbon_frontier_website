import {randomUUID} from "node:crypto";
import {getStore} from "@netlify/blobs";

// Only the public Roblox response goes in this store. The worker, owner
// dashboard and release clock always make decisions from the database.
const store = () => getStore({name:"cf-release-status",consistency:"strong"});
const key = "heartbeat-v1";
const maxAge = 6*3600;

// Each dashboard refresh requests fresh reports. Each owner mutation also
// fences off old readers BEFORE the SQL change, including maintenance edits
// that don't advance the publisher revision. Outlive an in-flight request.
export async function watchRelease(now, blobs=store()) {
  await blobs.setJSON(key,{liveUntil:now+120,id:randomUUID()});
}

export async function heartbeat(read,report,now,openStore=store) {
  let blobs, entry;
  try {
    blobs=openStore();
    entry=await blobs.getWithMetadata(key,{type:"json"});
  } catch {
    // A cache outage must never be interpreted as permission to join.
    blobs=null;
  }
  const snapshot=entry?.data;
  if(snapshot?.status?.ok && snapshot.expires>now && snapshot.expires<=now+maxAge)
    return {...snapshot.status,now};

  const {status,phase}=await read();
  const scheduled=phase==="scheduled" && status.at>now+90;
  // The release worker can change state without an owner request only for
  // imports and due jobs. Do not cache these or the final countdown.
  // A held gate is also stable until an owner action invalidates it.
  // Keeping the hold cached avoids continuous SQL during long maintenance.
  const stable=!phase || scheduled || phase==="failed" || phase==="import_failed";
  if(!blobs || snapshot?.liveUntil>now || !stable) {
    await report();
    return status;
  }
  const expires=scheduled ? Math.min(now+maxAge,status.at-90) : now+maxAge;
  if(!entry || entry.etag) {
    try {
      await blobs.setJSON(key,{status,expires},entry ? {onlyIfMatch:entry.etag} : {onlyIfNew:true});
    } catch {
      // This request already has a fresh SQL result. Retry on the next poll.
    }
  }
  return status;
}
