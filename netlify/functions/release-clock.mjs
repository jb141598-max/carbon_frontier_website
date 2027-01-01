import {getDatabase} from "@netlify/database";
import {current,publishingKey,dispatch} from "./_shared/releases.mjs";
import {checkClock} from "./_shared/release-wakeup.mjs";
export const config={schedule:"* * * * *"};
export default async function tick(){
  if(!publishingKey()) return;
  await checkClock(()=>current(getDatabase().pool),dispatch,Math.floor(Date.now()/1000));
}
