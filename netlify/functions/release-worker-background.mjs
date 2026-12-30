import {getDatabase} from "@netlify/database";
import {timingSafeEqual} from "node:crypto";
import {publishingKey} from "./_shared/releases.mjs";
import {filesStore,processRelease,sign} from "./_shared/release-publish.mjs";
export default async function worker(request){
  if(request.method!=="POST" || !publishingKey() || new URL(request.url).hostname!=="carbonfrontier.net") return;
  const body=await request.json().catch(()=>null);
  if(!Number.isSafeInteger(body?.revision) || typeof body.signature!=="string" ||
    !/^[a-f0-9]{64}$/.test(body.signature) ||
    !timingSafeEqual(Buffer.from(body.signature),Buffer.from(sign(body.revision)))) return;
  await processRelease(getDatabase().pool,body.revision,filesStore(),publishingKey());
}
