import {getDatabase} from "@netlify/database";
import {current,publishingKey} from "./_shared/releases.mjs";
import {sign} from "./_shared/release-publish.mjs";
export const config={schedule:"* * * * *"};
export default async function tick(){
  if(!publishingKey()) return;
  const {state,revision}=await current(getDatabase().pool);
  const p=state.plan;
  if(p?.phase!=="scheduled" || p.at>Date.now()/1000) return;
  // Bind dispatch to the exact approved revision. The worker claims it atomically.
  const r=await fetch("https://carbonfrontier.net/.netlify/functions/release-worker-background",{
    method:"POST",redirect:"error",headers:{"content-type":"application/json"},
    body:JSON.stringify({revision,signature:sign(revision)})});
  if(!r.ok) throw Error("Could not dispatch publication");
}
