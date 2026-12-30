import { ImportError,latestPublished,hash,placeExtension,importPlace } from "./release-sources.mjs";
import { getStore } from "@netlify/blobs";
import { current,save,partSize,places,readingKey,validFile,dispatch } from "./releases.mjs";

export const filesStore=()=>getStore({name:"cf-release-private",consistency:"strong"});
export {hash};

async function readFile(store,target,f) {
  if(!validFile(f)) throw Error("invalid");
  const bytes=Buffer.alloc(f.size);
  for(let i=0;i<f.parts.length;i++) {
    const raw=await store.get(target+"/"+f.parts[i],{type:"arrayBuffer"});
    if(!raw || raw.byteLength!==Math.min(partSize,f.size-i*partSize) || hash(new Uint8Array(raw))!==f.parts[i]) throw Error("chunk");
    bytes.set(new Uint8Array(raw),i*partSize);
  }
  const ext=placeExtension(bytes);
  if(!ext || !f.name.toLowerCase().endsWith(ext) || hash(bytes)!==f.sha) throw Error("signature");
  return new Blob([bytes],{type:/\.rbxlx$/i.test(f.name)?"application/xml":"application/octet-stream"});
}

export async function publishFile(target,file,key,request=fetch,wait=ms=>new Promise(r=>setTimeout(r,ms))) {
  const id=places[target];
  if(!id || !key) throw Error("No publishing destination");
  const form=new FormData();
  form.append("request",JSON.stringify({assetId:Number(id),assetType:"Place",published:true}));
  form.append("fileContent",file,target+(file.type==="application/xml"?".rbxlx":".rbxl"));
  const api=async(path,options={})=>{
    const r=await request("https://apis.roblox.com/assets/v1/"+path,{
      ...options,redirect:"error",headers:{"x-api-key":key},signal:AbortSignal.timeout(options.body?120000:15000)});
    if(!r.ok) throw Error("Roblox HTTP "+r.status);
    return r.json();
  };
  const op=await api("assets/"+id,{method:"PATCH",body:form});
  if(!/^operations\/[a-zA-Z0-9_-]+$/.test(op.path)) throw Error("Invalid operation");
  const until=Date.now()+200000;
  while(Date.now()<until) {
    await wait(3000);
    const result=await api(op.path);
    if(result.error) throw Error("Roblox rejected upload");
    if(!result.done) continue;
    const asset=result.response, v=Number(asset?.revisionId);
    if(asset?.path!=="assets/"+id || asset.isPublished!==true || !Number.isSafeInteger(v) || v<1) throw Error("Unconfirmed publication");
    return v;
  }
  throw Error("Confirmation timed out");
}

async function prepareRelease(db,revision,state,store,now) {
  const p=state.plan;
  const missed="The release time passed during import. Choose a later time.";
  if(p.importStarted || now>=p.at) {
    if(now<p.at && now-p.importStarted<960) return;
    p.phase="import_failed";
    p.error=now>=p.at ? missed : "Import timed out. Cancel and try again.";
    return save(db,revision,state,"import failed");
  }
  p.importStarted=now;
  const claim=await save(db,revision,state,"importing");
  if(!claim) return;
  try {
    const files={};
    if(!Object.keys(p.sources).length) throw Error("missing sources");
    for(const [target,version] of Object.entries(p.sources)) {
      const file=await importPlace(store,target,version,readingKey());
      if(!validFile(file)) throw Error("invalid manifest");
      files[target]=file;
    }
    if(p.at<=Date.now()/1000) throw new ImportError(missed);
    p.files=files;
    p.phase="scheduled";
  } catch(error) {
    p.phase="import_failed";
    p.error=error instanceof ImportError ? error.message : "Unable to download or store the selected places.";
  }
  // A cancellation while downloading invalidates this claim. Never publish from an import job.
  await save(db,claim,state,p.phase==="scheduled"?"scheduled":"import failed");
}

// Resolve both places once at the start of the launch. The publisher only
// receives a complete, immutable pair, even if Studio publishes again mid-job.
export async function launchFiles(plan,store,key,request=fetch) {
  const targets=Object.keys(plan.sources);
  const sources=await latestPublished(targets,key,request);
  const files={};
  for(const target of targets) {
    if(sources[target]<plan.sources[target]) throw new ImportError("Roblox returned an older test build. Check version history.");
    const file=sources[target]===plan.sources[target] ? plan.files[target] :
      await importPlace(store,target,sources[target],key,request);
    if(!validFile(file)) throw new ImportError("Missing or invalid test build.");
    files[target]=file;
  }
  return {sources,files};
}

async function refreshAtLaunch(db,revision,state,store,now) {
  const p=state.plan;
  p.phase="publishing";
  p.refreshing=true;
  p.started=now;
  const claim=await save(db,revision,state,"checking latest published versions");
  if(!claim) return;
  let builds;
  try {
    builds=await launchFiles(p,store,readingKey());
  } catch(error) {
    p.phase="import_failed";
    delete p.refreshing;
    p.error=error instanceof ImportError ? error.message : "Could not verify the latest test places at launch.";
    await save(db,claim,state,"launch import failed");
    return;
  }
  delete p.refreshing;
  Object.assign(p,builds,{phase:"scheduled",resolvedAt:Math.floor(Date.now()/1000)});
  const ready=await save(db,claim,state,"locked launch versions");
  // Give publishing its own worker time budget. Cron retries a missed dispatch.
  if(ready) await dispatch(ready).catch(()=>{});
}

export async function processRelease(db,revision,store,key,send=publishFile) {
  const row=await current(db);
  const {state}=row,p=state.plan,now=Math.floor(Date.now()/1000);
  if(!key || row.revision!==revision) return;
  if(p?.phase==="importing") return prepareRelease(db,revision,state,store,now);
  if(p?.phase==="publishing" && p.refreshing && now-p.started>=960) {
    p.phase="import_failed";
    delete p.refreshing;
    p.error="The launch import timed out.";
    return save(db,revision,state,"launch import timed out");
  }
  if(p?.phase!=="scheduled" || now<p.at) return;
  if(p.latestAtLaunch===true && !p.resolvedAt) return refreshAtLaunch(db,revision,state,store,now);
  p.phase="publishing";
  p.started=now;
  let rev=await save(db,revision,state,"publishing");
  if(!rev) return;
  let stage="File verification";
  try {
    const targets=Object.keys(places).filter(k=>p.files[k]);
    if(!targets.length || (p.sources && Object.keys(p.sources).some(k=>!targets.includes(k)))) throw Error("missing file");
    const blobs={};
    for(const target of targets) blobs[target]=await readFile(store,target,p.files[target]);
    for(const target of targets) {
      stage=target==="world"?"BuildWorld publication":"Main Menu publication";
      p.results[target]=await send(target,blobs[target],key);
      rev=await save(db,rev,state,"confirmed "+target);
      if(!rev) return;
    }
    const previousFiles=Object.fromEntries(targets.map(k=>[k,state.live?.files[k]]));
    state.previous=targets.every(k=>previousFiles[k]) ?
      {name:state.live.name,version:state.live.version,files:previousFiles}:null;
    state.live={...p,phase:"live",files:{...state.live?.files,...p.files},completed:Math.floor(Date.now()/1000)};
    Object.assign(state.minimum,p.results);
    if(p.restart) state.drainBefore=state.live.completed;
    state.plan=null;
    await save(db,rev,state,"published");
  } catch(error) {
    p.phase="failed";
    p.error=stage+" failed. "+(/^Roblox HTTP \d+$/.test(error.message)?error.message+". ":"")+"Check both public versions in Studio before reopening.";
    state.plan=p;
    await save(db,rev,state,"failed");
  }
}
