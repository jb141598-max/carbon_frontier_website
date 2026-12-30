import {createHash} from "node:crypto";
import {gunzipSync} from "node:zlib";

const staging = {
  world:{id:"98680981636145",name:"TestBuildWorld"},
  menu:{id:"116720661110641",name:"TestMenu"}
};
export const partSize=3*1024*1024, maxSize=100*1024*1024;
export const hash=bytes=>createHash("sha256").update(bytes).digest("hex");
export class ImportError extends Error {}
export function placeExtension(bytes) {
  if(bytes.subarray(0,14).equals(Buffer.from("3c726f626c6f782189ff0d0a1a0a","hex"))) return ".rbxl";
  if(/^(?:<\?xml[^>]*>\s*)?<roblox\s/.test(bytes.subarray(0,1024).toString("utf8").trimStart())) return ".rbxlx";
  return null;
}

async function api(path,key,name,scope,signal,request) {
  const response=await request("https://apis.roblox.com/"+path,{
    headers:{"x-api-key":key},redirect:"error",signal,cache:"no-store"
  });
  if(!response.ok) {
    const tip=[401,403].includes(response.status) ? " Check "+scope+" and the key owner's access." : "";
    throw new ImportError(name+" lookup failed (Roblox HTTP "+response.status+")."+tip);
  }
  return response.json();
}

export async function latestPublished(targets,key,request=fetch) {
  if(!Array.isArray(targets) || !targets.length || targets.length>2 ||
    new Set(targets).size!==targets.length || targets.some(t=>typeof t!=="string" || !Object.hasOwn(staging,t)))
    throw new ImportError("Select TestMenu, TestBuildWorld or both.");
  const signal=AbortSignal.timeout(18000);
  return Object.fromEntries(await Promise.all(targets.map(async target=>{
    const {name,id}=staging[target], path="assets/"+id+"/versions";
    const params=new URLSearchParams({maxPageSize:"50",filter:"published == true"});
    const seen=new Set();
    let latest=0;
    // The API documents no sort order. Never settle for a partially read history.
    while(true) {
      const data=await api("assets/v1/"+path+"?"+params,key,name,"asset:read",signal,request);
      if(!Array.isArray(data.assetVersions ?? [])) throw new ImportError("Invalid history for "+name+".");
      for(const row of data.assetVersions || []) {
        if(row?.published!==true) continue;
        const n=Number(row.path?.split("/").pop());
        if(!Number.isSafeInteger(n) || n<1 || row.path!==path+"/"+n)
          throw new ImportError("Could not verify the published version of "+name+".");
        latest=Math.max(latest,n);
      }
      const token=data.nextPageToken;
      if(!token) break;
      if(typeof token!=="string" || seen.has(token) || seen.size>=99)
        throw new ImportError("Could not read the full history of "+name+". Try a manual upload.");
      seen.add(token);
      params.set("pageToken",token);
    }
    if(!latest) throw new ImportError("Publish "+name+" in Studio before scheduling.");
    return [target,latest];
  })));
}

async function download(location,name,request) {
  // The temporary CDN URL is never persisted or given our Open Cloud key.
  const url=new URL(location);
  if(url.protocol!=="https:" || url.username || url.password || url.port ||
    !url.hostname.endsWith(".rbxcdn.com")) throw new ImportError("Invalid Roblox download address for "+name+".");
  const response=await request(url.href,{redirect:"error",signal:AbortSignal.timeout(120000)});
  if(!response.ok || !response.body) throw new ImportError("Download failed for "+name+" (HTTP "+response.status+").");
  const limit=new ImportError(name+" exceeds the 100 MiB limit.");
  if(Number(response.headers.get("content-length"))>maxSize) { await response.body.cancel(); throw limit; }
  let size=0;
  const chunks=[];
  for await (const chunk of response.body) {
    size+=chunk.byteLength;
    if(size>maxSize) throw limit;
    chunks.push(chunk);
  }
  const bytes=Buffer.concat(chunks,size);
  // Fetch decodes Content-Encoding, but some objects contain gzip bytes themselves.
  return bytes[0]===31 && bytes[1]===139 ? gunzipSync(bytes,{maxOutputLength:maxSize}) : bytes;
}

export async function importPlace(store,target,version,key,request=fetch) {
  if(!Object.hasOwn(staging,target) || !Number.isSafeInteger(version) || version<1) throw new ImportError("Invalid source version.");
  const {name,id}=staging[target];
  const data=await api("asset-delivery-api/v1/assetId/"+id+"/version/"+version,key,name,
    "legacy-asset:manage",AbortSignal.timeout(15000),request);
  if(!data.location) throw new ImportError("Roblox did not provide "+name+" v"+version+". Check legacy-asset:manage.");
  const bytes=await download(data.location,name,request);
  const ext=placeExtension(bytes);
  if(bytes.length<=32 || !ext) throw new ImportError(name+" v"+version+" is not a valid Roblox place file.");
  const parts=[];
  for(let i=0;i<bytes.length;i+=partSize) {
    const part=bytes.subarray(i,i+partSize), digest=hash(part);
    await store.set(target+"/"+digest,part.buffer.slice(part.byteOffset,part.byteOffset+part.byteLength),{onlyIfNew:true});
    parts.push(digest);
  }
  return {name:name+"-v"+version+ext,size:bytes.length,sha:hash(bytes),parts};
}
