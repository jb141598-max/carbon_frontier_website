import {pacific,nz,names,zoneName,wallTime,instants,displayTime} from "./release-time.mjs?v=1";

(() => {
  "use strict";
  const $=id=>document.getElementById(id), main=document.querySelector("main");
  const destination={menu:"Main Menu",world:"BuildWorld"};
  const staging={world:"TestBuildWorld",menu:"TestMenu"};
  const sourceInfo=sources=>Object.entries(sources||{}).map(([k,v])=>staging[k]+" v"+v).join(", ");
  const feedback=text=>$("feedback").textContent=text;
  const device=Intl.DateTimeFormat().resolvedOptions().timeZone || nz;
  const preference="cf-release-time-zone";
  const zones=new Set([...names.keys(),device,...(Intl.supportedValuesOf?.("timeZone")||[])]);
  const label=z=>zoneName(z)+(z===device?" (local)":"");
  let zone=device;
  try {
    const saved=localStorage.getItem(preference);
    if(zones.has(saved)) zone=saved;
  } catch {}
  for(const z of zones) $("time-zone").add(new Option(label(z),z,z===zone,z===zone));
  const rows=t=>[...new Set([zone,device,nz,pacific,"UTC"])].map(z=>[label(z),displayTime(t,z)]);
  const date=t=>"\n\n"+rows(t).map(r=>r.join(" · ")).join("\n");
  function showTimes(id,t) {
    const key=zone+"@"+t;
    if($(id).dataset.time===key && $(id).childElementCount) return;
    $(id).dataset.time=key;
    $(id).replaceChildren(...rows(t).map(([name,time])=>{
      const row=document.createElement("div"), value=document.createElement("span");
      value.textContent=time;
      row.append(name,value);
      return row;
    }));
  }
  function selectedTime() {
    const choices=instants($("when").value,zone);
    const pick=Number($("occurrence").value);
    return choices.length===1 ? choices[0] : choices.includes(pick) ? pick : null;
  }
  function previewTime(preferred=Number($("occurrence").value)) {
    const field=$("when"), choices=instants(field.value,zone);
    $("repeat").hidden=choices.length<2;
    const select=$("occurrence");
    select.disabled=choices.length<2;
    select.required=choices.length>1;
    if(choices.length>1 && select.dataset.choices!==choices.join()) {
      select.dataset.choices=choices.join();
      select.replaceChildren(new Option("Choose an occurrence…",""),...choices.map((t,i)=>
        new Option((i?"Second":"First")+" · "+displayTime(t,zone),String(t))));
    }
    select.value=choices.includes(preferred)?String(preferred):"";
    const error=field.value && !choices.length ? "This time doesn’t exist in "+zoneName(zone)+". Choose another time." : "";
    field.setCustomValidity(error);
    $("zone").classList.toggle("invalid",!!error);
    const t=selectedTime();
    if(t===null) $("zone").textContent=error;
    else showTimes("zone",t);
  }
  function setTime(t) {
    $("when").value=wallTime(t,zone);
    previewTime(Math.floor(t/60)*60);
  }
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
    const latest=$("source").value==="latest";
    $("source-note").textContent=latest ?
      "Publish changes to your test places in Studio. At launch the scheduler checks again and uses the latest published builds. Drafts are excluded." :
      "Scheduling locks in the versions published now. Later changes stay out of this release.";
    $("published").hidden=manual;
    $("uploads").hidden=!manual;
    $("approval").textContent=manual ? "I approve these files and their public destinations." :
      latest ? "I approve releasing the latest versions published to the selected test places at launch." :
      "I approve releasing the versions published now to their public destinations.";
    previewTime();
    $("effect").textContent=$("restart").checked ?
      "At release, new world joins pause. Active factories wait for a confirmed save before moving. Publishing starts on the next clock tick." :
      "Existing sessions stay on their current build. New world joins pause during publishing. Only use this for compatible updates.";
  }
  let incidentRevision;
  function renderMaintenance(s,hold) {
    const e=s.emergency||{revision:0,active:false}, active=e.active;
    const label=reason=>Array.from($("reason").options).find(o=>o.value===reason)?.textContent||"Maintenance in progress";
    if(incidentRevision!==e.revision){
      incidentRevision=e.revision;
      $("reason").value=e.reason||"general";
      $("estimate").value="0";
    }
    $("incident").textContent=active?"Active":"Off";
    $("emergency").classList.toggle("active",active);
    $("start-emergency").textContent=active?"Update notice":"Start maintenance";
    $("stop-emergency").hidden=!active;
    $("active-notice").hidden=!active;
    if(active){
      const eta=e.until ? (e.until<=data.now?"Estimate passed":"Estimated return · "+displayTime(e.until,zone)):"No estimate";
      $("active-notice").textContent=label(e.reason)+" · "+eta+
        (hold || s.gate!=="open"?" · Another hold also applies.":"");
    }
    $("incidents").replaceChildren();
    for(const item of e.history||[]) entry("incidents",item.action,
      displayTime(item.at,zone)+(item.until?" · Estimate "+displayTime(item.until,zone):""));
    if(!e.history?.length) entry("incidents","No maintenance activity yet","");
  }
  function render(changed) {
    const {state:s,history,servers,configured,now}=data, p=s.plan, planned=p?.phase==="scheduled" && !p.resolvedAt;
    main.hidden=false;
    const importing=p?.phase==="importing", importFailed=p?.phase==="import_failed";
    $("phase").textContent=p?.refreshing?"Fetching latest builds":p?.resolvedAt && p.phase==="scheduled"?"Ready to publish":importing?"Importing from Roblox":importFailed?"Import failed":p?.phase||"No release queued";
    const hold=p && !importing && !importFailed && p.at<=now;
    renderMaintenance(s,hold);
    $("gate").textContent=s.emergency?.active?"Maintenance":hold?"Release hold":({open:"Open",pause:"Joins paused",maintenance:"Maintenance"})[s.gate];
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
    $("when-label").textContent=p?"Postpone to":"Release time";
    if(changed && p) setTime(p.at+1800);
    if(p){
      $("title").textContent=p.name+" · "+p.version;
      const follow=p.latestAtLaunch && !p.resolvedAt;
      $("source-mode").textContent=p.sources ? (follow ?
        "Latest at launch · The versions below are the initial snapshot. Later Studio publishes to these test places are included automatically." :
        p.resolvedAt?"Launch versions confirmed":"Pinned · Later Studio publishes are excluded.") : "";
      $("switch-mode").hidden=!planned || !p.sources || p.rollback || now>=p.at;
      $("switch-mode").textContent=follow?"Pin the original versions":"Use latest at launch";
      $("targets").replaceChildren();
      if(importing || importFailed) for(const [k,v] of Object.entries(p.sources))
        entry("targets",staging[k]+" v"+v+" → "+destination[k],importing?"Downloading and verifying…":"Not scheduled");
      if(!importFailed) for(const [k,f] of Object.entries(p.files)) entry("targets",f.name+" → "+destination[k],
        (p.results[k]?"Confirmed version "+p.results[k]+" · ":"")+"SHA-256 "+f.sha);
      showTimes("scheduled-times",p.at);
      $("deadline").textContent="Release time · "+p.notice+" · "+(p.restart?"Return after save":"Keep sessions");
      $("outcome").textContent=p.refreshing?"Checking both the version history and files before publishing.":importFailed ? p.error+" No public places changed. Clear this import to try again." :
        importing ? "You can close this page. The countdown will start once all selected places are ready." : p.error||(!planned?"Keep joins paused until both public places are verified.":"");
    }
    document.querySelectorAll("[data-op]").forEach(b=>b.disabled=!!s.emergency?.active || b.dataset.op===s.gate || ["publishing","failed"].includes(p?.phase));
    $("rollback-info").textContent=s.previous?"Restore "+s.previous.version+" · "+Object.keys(s.previous.files).map(k=>destination[k]).join(", "):"Available once a replaced file has a previous approved version.";
    $("rollback").hidden=!s.previous||!!p||!configured;
    $("servers").replaceChildren();
    entry("servers","Live reports","Allow up to 30 seconds for active servers to check in after opening this page.");
    for(const r of servers) entry("servers",(r.place==="81191898958807"?"Main Menu":"BuildWorld")+" · v"+r.version+" · "+r.status,
      r.servers+" server(s) · "+r.players+" player(s)");
    if(!servers.length) entry("servers","No reports","Older builds without the release listener aren’t visible here.");
    $("history").replaceChildren();
    for(const r of history) entry("history",r.action+(r.info?.name?" · "+r.info.name+" "+r.info.version:""),
      displayTime(Date.parse(r.occurred_at)/1000,zone)+" · #"+r.revision+(r.info?.sources?" · "+sourceInfo(r.info.sources):"")+(r.info?.error?" · "+r.info.error:""));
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
      if(op!=="emergency"){
        $("plan").reset(); $("time-zone").value=zone; setTime(Date.now()/1000+3600);
      }
    } catch(e){feedback(e.message)}
    finally {busy=false;main.inert=false;await refresh(true)}
  }
  setTime(Date.now()/1000+3600);
  $("time-zone").onchange=()=>{
    const at=selectedTime();
    zone=$("time-zone").value;
    try { localStorage.setItem(preference,zone); } catch {}
    $("approve").checked=false;
    if(at!==null) setTime(at);
    render(false);
  };
  $("plan").oninput=e=>{if(e.target!==$("approve")) $("approve").checked=false;preview()};
  $("plan").onsubmit=e=>{
    e.preventDefault();
    const at=selectedTime();
    if(at===null) return feedback("Choose a valid release time.");
    if(data.state.plan) return change("postpone","Move this release to the following time?"+date(at),{at});
    if($("source").value!=="local"){
      const latestAtLaunch=$("source").value==="latest";
      const sources=Object.keys(staging).filter(k=>$("use-"+k).checked);
      if(!sources.length) return feedback("Select at least one test place.");
      return change("schedule",(latestAtLaunch?"Use the latest published builds when launch starts, including later Studio publishes?":"Pin the versions published now for this release?")+date(at)+"\n\n"+
        sources.map(k=>staging[k]+" → "+destination[k]).join("\n"),
        {at,sources,latestAtLaunch,version:$("version").value,name:$("name").value,approved:$("approve").checked,
          restart:$("restart").checked,notice:$("message").value});
    }
    const files=Object.keys(destination).map(k=>[k,$(k).files[0]]).filter(([,f])=>f);
    if(!files.length) return feedback("Select at least one place file.");
    change("schedule","Schedule these files for automatic publication?"+date(at)+"\n\n"+files.map(([k,f])=>f.name+" → "+destination[k]).join("\n"),
      {at,files:{},version:$("version").value,name:$("name").value,approved:$("approve").checked,
        restart:$("restart").checked,notice:$("message").value},files);
  };
  $("refresh").onclick=()=>refresh();
  $("switch-mode").onclick=()=>{
    const p=data.state.plan;
    const latestAtLaunch=!p.latestAtLaunch;
    const question=latestAtLaunch ?
      "Include all later Studio publishes to the selected test places up to launch? The scheduler will verify the latest versions before publishing." :
      "Use the original snapshot and ignore later publishes? "+sourceInfo(p.sources);
    change("sourceMode",p.name+" · "+p.version+"\n"+question+date(p.at)+"\n\n"+
      Object.keys(p.sources).map(k=>staging[k]+" → "+destination[k]).join("\n"),{latestAtLaunch,approved:true});
  };
  $("now").onclick=()=>change("now","Start the release hold now and publish on the next clock tick?");
  $("cancel").onclick=()=>change("cancel",$("cancel").textContent+"?");
  $("resolve").onclick=()=>change("resolve","Have you verified both public versions in Roblox? This clears the failed job and leaves joins paused.",{reviewed:true});
  $("rollback").onclick=()=>{
    const at=selectedTime();
    if(at===null) { $("when").reportValidity(); $("occurrence").reportValidity(); return; }
    change("rollback","Republish the previous approved files? Confirm they can read current saves."+date(at),
      {at,restart:true,notice:"maintenance",approved:true})};
  $("start-emergency").onclick=()=>{
    const minutes=Number($("estimate").value);
    const question=data.state.emergency?.active?"Update the notice for all public servers?":
      "Start emergency maintenance? New factory joins will pause and players will return to the menu after a confirmed save.";
    change("emergency",question+"\n\n"+$("reason").selectedOptions[0].textContent+
      (minutes?" · About "+minutes+" min":" · No estimate")+"\nYou must end maintenance manually.",
      {emergencyRevision:incidentRevision,active:true,reason:$("reason").value,minutes});
  };
  $("stop-emergency").onclick=()=>change("emergency",
    "End emergency maintenance? World joins resume unless another hold applies.",
    {emergencyRevision:incidentRevision,active:false});
  for(const b of document.querySelectorAll("[data-op]")) b.onclick=()=>change(b.dataset.op,b.textContent+" now?");
  // Only the display polls here. The server-side clock runs independently.
  let lastActivity=Date.now();
  const idle=()=>Date.now()-lastActivity>=5*60*1000;
  function wakeDashboard(event) {
    if(document.hidden) return;
    const resume=idle() || event.type==="visibilitychange";
    lastActivity=Date.now();
    if(resume) setTimeout(()=>{if(!document.hidden && !main.hidden) refresh(true)},1000);
  }
  for(const event of ["visibilitychange","pointerdown","keydown","wheel","touchstart"])
    document.addEventListener(event,wakeDashboard,{passive:true});
  refresh();
  setInterval(tick,1000);
  setInterval(()=>{
    if(document.hidden || main.hidden) return;
    const p=data?.state.plan;
    const watching=p && (["importing","publishing"].includes(p.phase) ||
      (p.phase==="scheduled" && p.at-Date.now()/1000-offset<=300));
    if(!idle() || watching) refresh(true);
  },15000);
})();
