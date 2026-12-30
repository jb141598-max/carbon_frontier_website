import {getDatabase} from "@netlify/database";
import {json,verifyMutationOrigin,verifyGoogleRequest,createViewer,loadAccessState} from "./_shared/wiki-security.mjs";
import {filesStore,hash} from "./_shared/release-publish.mjs";
import {places,partSize} from "./_shared/releases.mjs";

export const config={path:"/api/release-upload"};
export default async function handler(request){
  if(request.method!=="POST" || !verifyMutationOrigin(request)) return json({error:"Invalid origin."},403);
  const auth=await verifyGoogleRequest(request);
  if(!auth.ok) return json({error:"Sign in again."},401);
  const target=new URL(request.url).searchParams.get("target");
  if(!Object.hasOwn(places,target)) return json({error:"Invalid destination."},400);
  const viewer=createViewer(await loadAccessState(getDatabase().pool),auth.account);
  if(!viewer.canManageAdmins) return json({error:"Owner access required."},403);
  const bytes=await request.arrayBuffer();
  if(!bytes.byteLength || bytes.byteLength>partSize) return json({error:"Invalid part size."},400);
  const digest=hash(new Uint8Array(bytes));
  await filesStore().set(target+"/"+digest,bytes,{onlyIfNew:true});
  return json({digest});
}
