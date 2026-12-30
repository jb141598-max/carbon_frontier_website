(() => {
  "use strict";
  const $=id=>document.getElementById(id), main=document.querySelector("main");
  const destination={menu:"Main Menu",world:"BuildWorld"};
  const staging={world:"TestBuildWorld",menu:"TestMenu"};
  const sourceInfo=sources=>Object.entries(sources||{}).map(([k,v])=>staging[k]+" v"+v).join(", ");
  const feedback=text=>$("feedback").textContent=text;
  const date=t=>new Date(t*1000).toLocaleString();
  const localTime=t=>{
    const d=new Date(t*1000);
    return new Date(d.getTime()-d.getTimezoneOffset()*60000).toISOString().slice(0,16);
  };
  let token, data, busy=false, offset=0;
  try { token=JSON.parse(localStorage.getItem("carbon-frontier-google-session-v1"))?.idToken; } catch {}
  const login=()=>location.replace("/login?return=%2Freleases");
  if(!token) return login();
  async function post(body,target) {
    const r=await fetch(target?"/api/release-upload?target="+target:"/api/team-board",{
      method:"POST",cache:"no-store",headers:{Authorization:"Bearer "+token,
        "Content-Type":target?"application/octet-stream":"application/json"},
      body:target?body:JSON.stringify({action:"release",...body})});
    if(r.status===401) login();
    if([401,403].includes(r.status)) { main.hidden=true; data=null; }
    const result=await r.json().catch(()=>({}));
    if(!r.ok) throw Error(result.error||"Request failed. Refresh to check the current status.");
    return result;
  }
  function entry(id,title,note) {
    const row=document.createElement("div"), small=document.createElement("small");
    row.className="entry"; small.textContent=note; row.append(title,small); $(id).append(row);
  }
  function tick() {
    const p=data?.state.plan;
    if(!p || p.phase!=="scheduled") { $("countdown").textContent=""; return; }
    const t=Math.ceil(p.at-Date.now()/1000-offset);
    $("countdown").textContent=t>0 ? Math.floor(t/3600)+"h "+Math.floor(t%3600/60)+"m "+t%60+"s" : "Waiting for publisher…";
  }
  function preview() {
    const manual=$("source").value==="local";
    $("published").hidden=manual;
    $("uploads").hidden=!manual;
    $("approval").textContent=manual ? "I approve these files and their public destinations." :
      "I approve releasing the selected test builds to their public destinations.";
    const t=Date.parse($("when").value);
    $("zone").textContent=Intl.DateTimeFormat().resolvedOptions().timeZone+(Number.isFinite(t)?" · "+new Date(t).toUTCString():"");
    $("effect").textContent=$("restart").checked ?
      "At release, new world joins pause. Active factories wait for a confirmed save before moving. Publishing starts on the next clock tick." :
      "Existing sessions stay on their current build. New world joins pause during publishing. Only use this for compatible updates.";
  }
  function render(changed) {
    const {state:s,history,servers,configured,now}=data, p=s.plan, planned=p?.phase==="scheduled";
    main.hidden=false;
    const importing=p?.phase==="importing", importFailed=p?.phase==="import_failed";
    $("phase").textContent=importing?"Importing from Roblox":importFailed?"Import failed":p?.phase||"No release queued";
    $("gate").textContent=p && !importing && !importFailed && p.at<=now ? "Release hold" : ({open:"Open",pause:"Joins paused",maintenance:"Maintenance"})[s.gate];
    $("gate").className=$("gate").textContent==="Open"?"open":"";
    $("current").textContent=s.live?"Last published · "+s.live.name+" · "+s.live.version:"No publication recorded yet.";
    $("key").hidden=configured;
    $("draft").hidden=$("options").hidden=$("notice-label").hidden=!!p;
    $("scheduled").hidden=!p;
    $("timing").hidden=$("timing").disabled=!!p && !planned;
    $("plan-heading").textContent=p?"Current release":"Schedule an update";
    for(const id of ["approve","name","version","menu","world","message","restart"]) $(id).disabled=!!p;
    $("submit").textContent=p?"Postpone":"Schedule release";
    $("submit").hidden=!!p && !planned;
    $("submit").disabled=!p && !configured;
    $("now").hidden=!planned;
    $("cancel").hidden=!planned && !importing && !importFailed;
    $("cancel").textContent=importing?"Cancel import":importFailed?"Clear failed import":"Cancel schedule";
    $("resolve").hidden=!(p?.phase==="failed" || (p?.phase==="publishing" && now-p.started>=960));
    if(changed && p) $("when").value=localTime(p.at+1800);
    if(p){
      $("title").textContent=p.name+" · "+p.version;
      $("targets").replaceChildren();
      if(importing || importFailed) for(const [k,v] of Object.entries(p.sources))
        entry("targets",staging[k]+" v"+v+" → "+destination[k],importing?"Downloading and verifying…":"Not scheduled");
      for(const [k,f] of Object.entries(p.files)) entry("targets",f.name+" → "+destination[k],
        (p.results[k]?"Confirmed version "+p.results[k]+" · ":"")+"SHA-256 "+f.sha);
      $("deadline").textContent=date(p.at)+" · "+p.notice+" · "+(p.restart?"Return after save":"Keep sessions");
      $("outcome").textContent=importFailed ? p.error+" No public places changed. Clear this import to try again." :
        importing ? "You can close this page. The countdown will start once all selected places are ready." : p.error||(!planned?"Keep joins paused until both public places are verified.":"");
    }
    document.querySelectorAll("[data-op]").forEach(b=>b.disabled=b.dataset.op===s.gate || ["publishing","failed"].includes(p?.phase));
    $("rollback-info").textContent=s.previous?"Restore "+s.previous.version+" · "+Object.keys(s.previous.files).map(k=>destination[k]).join(", "):"Available once a replaced file has a previous approved version.";
    $("rollback").hidden=!s.previous||!!p||!configured;
    $("servers").replaceChildren();
    for(const r of servers) entry("servers",(r.place==="81191898958807"?"Main Menu":"BuildWorld")+" · v"+r.version+" · "+r.status,
      r.servers+" server(s) · "+r.players+" player(s)");
    if(!servers.length) entry("servers","No reports","Older builds without the release listener aren’t visible here.");
    $("history").replaceChildren();
    for(const r of history) entry("history",r.action+(r.info?.name?" · "+r.info.name+" "+r.info.version:""),
      new Date(r.occurred_at).toLocaleString()+" · #"+r.revision+(r.info?.sources?" · "+sourceInfo(r.info.sources):"")+(r.info?.error?" · "+r.info.error:""));
    if(!history.length) entry("history","No changes yet","Scheduling and publishing activity will appear here.");
    tick(); preview();
  }
  async function refresh(silent=false){
    if(busy) return;
    busy=true;
    try {
      const next=await post({op:"read"});
      const changed=next.revision!==data?.revision;
      offset=next.now-Date.now()/1000;
      data=next; render(changed);
      if(!silent) feedback("");
    }catch(e){feedback(e.message)}finally{busy=false}
  }
  async function upload(file,target){
    if(!file.size || file.size>100*1024*1024 || !/\.rbxlx?$/i.test(file.name)) throw Error("Choose a .rbxl or .rbxlx up to 100 MiB.");
    const hash=new Uint8Array(await crypto.subtle.digest("SHA-256",await file.arrayBuffer()));
    const sha=Array.from(hash,b=>b.toString(16).padStart(2,"0")).join("");
    const parts=[],size=3*1024*1024;
    for(let i=0;i<file.size;i+=size){
      feedback("Uploading "+file.name+" · "+(1+i/size)+" of "+Math.ceil(file.size/size));
      parts.push((await post(file.slice(i,i+size),target)).digest);
    }
    return {name:file.name,size:file.size,sha,parts};
  }
  async function change(op,question,fields={},files=[]) {
    if(busy || !data || !confirm(question)) return;
    busy=true; main.inert=true;
    try{
      for(const [k,file] of files) fields.files[k]=await upload(file,k);
      feedback(fields.sources?"Checking published versions on Roblox…":"Saving release settings…");
      await post({op,revision:data.revision,...fields});
      feedback(fields.sources?"":"Release settings updated.");
      $("plan").reset(); $("when").value=localTime(Date.now()/1000+3600);
    } catch(e){feedback(e.message)}
    finally {busy=false;main.inert=false;await refresh(true)}
  }
  $("when").value=localTime(Date.now()/1000+3600);
  $("plan").oninput=e=>{if(e.target!==$("approve")) $("approve").checked=false;preview()};
  $("plan").onsubmit=e=>{
    e.preventDefault();
    const at=Date.parse($("when").value)/1000;
    if(data.state.plan) return change("postpone","Move this release to "+date(at)+"?",{at});
    if($("source").value==="published"){
      const sources=Object.keys(staging).filter(k=>$("use-"+k).checked);
      if(!sources.length) return feedback("Select at least one test place.");
      return change("schedule","Lock in the latest published versions now and publish at "+date(at)+"?\n"+
        sources.map(k=>staging[k]+" → "+destination[k]).join("\n"),
        {at,sources,version:$("version").value,name:$("name").value,approved:$("approve").checked,
          restart:$("restart").checked,notice:$("message").value});
    }
    const files=Object.keys(destination).map(k=>[k,$(k).files[0]]).filter(([,f])=>f);
    if(!files.length) return feedback("Select at least one place file.");
    change("schedule","Approve automatic publication at "+date(at)+"?\n"+files.map(([k,f])=>f.name+" → "+destination[k]).join("\n"),
      {at,files:{},version:$("version").value,name:$("name").value,approved:$("approve").checked,
        restart:$("restart").checked,notice:$("message").value},files);
  };
  $("refresh").onclick=()=>refresh();
  $("now").onclick=()=>change("now","Start the release hold now and publish on the next clock tick?");
  $("cancel").onclick=()=>change("cancel",$("cancel").textContent+"?");
  $("resolve").onclick=()=>change("resolve","Have you verified both public versions in Roblox? This clears the failed job and leaves joins paused.",{reviewed:true});
  $("rollback").onclick=()=>{const at=Date.parse($("when").value)/1000;
    change("rollback","Republish the previous approved files at "+date(at)+"? Confirm that they can read current saves.",
      {at,restart:true,notice:"maintenance",approved:true})};
  for(const b of document.querySelectorAll("[data-op]")) b.onclick=()=>change(b.dataset.op,
    b.dataset.op==="maintenance"?"Pause world joins and return active players after saving now?":b.textContent+" now?");
  refresh();setInterval(tick,1000);setInterval(()=>{if(!document.hidden && !main.hidden) refresh(true)},15000);
})();
