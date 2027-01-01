import {randomUUID} from "node:crypto";
import {getStore} from "@netlify/blobs";

// This store can defer a database check, never authorize a publication.
const key = "next-check-v1";
const maxSleep = 6 * 60 * 60;
const store = () => getStore({name:"cf-release-clock", consistency:"strong"});

// Invalidate BEFORE an owner can bring the deadline forward. A unique ETag
// protects against a previous tick finishing after this write. Keep checking
// SQL while the owner request is in flight, even if it times out or conflicts.
export async function wakeClock(blobs = store()) {
  await blobs.setJSON(key, {pendingUntil:Math.floor(Date.now()/1000)+120, id:randomUUID()});
}

export async function checkClock(read, dispatch, now, openStore = store) {
  let blobs, snapshot;
  try {
    blobs = openStore();
    snapshot = await blobs.getWithMetadata(key, {type:"json"});
    const wake = snapshot?.data?.wake;
    if (Number.isSafeInteger(wake) && wake > now && wake <= now + maxSleep) return;
  } catch {
    // An outage or corrupt entry must not disable existing releases.
    console.warn("Release clock unavailable in Blobs. Checking SQL directly.");
    blobs = null;
  }

  const {state, revision} = await read();
  const p = state.plan;
  // During active jobs keep the original minute-by-minute recovery checks.
  if (p?.phase === "importing") {
    if (!p.importStarted || now-p.importStarted >= 960 || now >= p.at) return dispatch(revision);
    return;
  }
  if (p?.phase === "publishing") {
    if (p.refreshing && now-p.started >= 960) return dispatch(revision);
    return;
  }
  if (p?.phase === "scheduled" && p.at <= now) return dispatch(revision);
  if (!blobs || snapshot?.data?.pendingUntil > now) return;

  const wake = p?.phase === "scheduled" ? Math.min(now + maxSleep, p.at) : now + maxSleep;
  if (snapshot && !snapshot.etag) return;
  try {
    // Losing the conditional write means a newer tick or owner edit won.
    await blobs.setJSON(key, {wake}, snapshot ? {onlyIfMatch:snapshot.etag} : {onlyIfNew:true});
  } catch {
    console.warn("Could not cache the next release check. Retrying next minute.");
  }
}
