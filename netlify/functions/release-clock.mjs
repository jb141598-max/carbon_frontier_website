import {getDatabase} from "@netlify/database";
import {current,publishingKey,dispatch} from "./_shared/releases.mjs";
export const config={schedule:"* * * * *"};
export default async function tick(){
  if(!publishingKey()) return;
  const {state,revision}=await current(getDatabase().pool);
  const p=state.plan;
  const now=Date.now()/1000;
  if(p?.phase==="importing" && (!p.importStarted || now-p.importStarted>=960 || now>=p.at))
    return dispatch(revision);
  if(p?.phase==="publishing" && p.refreshing && now-p.started>=960) return dispatch(revision);
  if(p?.phase==="scheduled" && p.at<=now) await dispatch(revision);
}
