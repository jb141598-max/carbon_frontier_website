(() => {
  "use strict";
  const $ = id => document.getElementById(id);
  const key = "carbon-frontier-google-session-v1";
  const form = $("card-form");
  const fields = form.elements;
  const main = document.querySelector("main");
  let board, editing, dragging, busy = false, sequence = 0;
  let token;
  try { token = JSON.parse(localStorage.getItem(key))?.idToken; } catch {}
  if (!token) { location.replace("/login?return=" + encodeURIComponent(location.pathname + location.search + location.hash)); return; }

  function node(tag, text, cls) {
    const el = document.createElement(tag);
    if (text != null) el.textContent = text;
    if (cls) el.className = cls;
    return el;
  }
  const member = id => board.members.find(m => m.id === id);
  const name = m => m.username.startsWith("member-") ? "Member " + m.id.slice(0,6) : "@" + m.username;
  function avatar(m) {
    return node("span", m.username.slice(0,2).toUpperCase(), "avatar");
  }
  function button(text, cls, handler) {
    const el = node("button", text, cls);
    el.type = "button";
    el.addEventListener("click", handler);
    return el;
  }
  async function api(data) {
    const response = await fetch("/api/team-board", {
      method: data ? "POST" : "GET", cache: "no-store",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify(data),
    });
    if (response.status === 401) location.replace("/login?return=" + encodeURIComponent(location.pathname + location.search + location.hash));
    if (response.status === 401 || (response.status === 403 && !data)) {
      main.hidden = true;
      board = null;
      $("lanes").replaceChildren();
      $("members").replaceChildren();
      $("inbox-list").replaceChildren();
      conversations.clear();
      document.querySelectorAll("dialog[open]").forEach(d => d.close());
      document.querySelector(".cf-board-link")?.remove();
    }
    const result = await response.json();
    if (!response.ok) {
      const error = new Error(result.error || "Unable to reach the board.");
      error.status = response.status;
      throw error;
    }
    return result;
  }
  async function refresh() {
    const current = ++sequence;
    try {
      const next = await api();
      if (current !== sequence) return;
      const columnsChanged = JSON.stringify(next.columns) !== JSON.stringify(board?.columns);
      const changed = JSON.stringify(next) !== JSON.stringify(board);
      const previous = board;
      const optionsChanged = JSON.stringify(next.options) !== JSON.stringify(previous?.options);
      const membersChanged = JSON.stringify(next.members) !== JSON.stringify(previous?.members);
      board = next;
      $("notice").textContent = "";
      main.hidden = false;
      if (!previous) {
        readVolume();
        readSupportSound();
        lastNotice = next.latest || 0;
      } else chimeForNotice(next.latest, next.latest === next.support);
      $("support-open").hidden = !next.linked;
      $("audit-open").hidden = !next.owner;
      $("release-open").hidden = !next.owner;
      $("release-open").onclick = () => location.assign("/releases");
      if (!next.owner && audit.open) audit.close();
      setUnread(next.unread);
      if (changed) {
        if (optionsChanged) updateFilter(previous);
        if (!board.manager) {
          $("label-dialog").close();
          $("membership").close();
          $("role-picker").close();
        } else if ((optionsChanged || previous?.owner !== next.owner) && $("label-dialog").open) renderLabels();
        if ($("membership").open && !member(editingMember.id)) $("membership").close();
        if ($("editor").open && (optionsChanged || membersChanged)) syncCardChoices(previous);
        render();
        if ($("editor").open && editing) {
          const card = next.cards.find(c => c.id === editing.id);
          if (!card) {
            $("editor").close();
            $("notice").textContent = "This card was removed.";
          }
        }
        if ($("inbox").open && previous?.unread !== next.unread) loadInbox();
        if ($("people").open) renderMembers();
        if (!board.manager) $("column-dialog").close();
        else if (columnsChanged && $("column-dialog").open) renderColumns();
        if (columnsChanged) {
          const selected = fields.status.value;
          fields.status.replaceChildren(...board.columns.map(c => new Option(c.name, c.name)));
          if ($("editor").open) {
            fields.status.value = selected;
            if (!fields.status.value) form.querySelector(".feedback").textContent = "This column changed. Choose another status.";
          }
        }
      }
      if (!next.owner) $("codex-dialog").close();
      if (!previous) {
        openFromLink();
        const code = new URLSearchParams(location.hash.slice(1)).get("connect-codex");
        if (code && next.owner && /^[a-f0-9]{64}$/.test(code)) {
          history.replaceState(null, "", location.pathname + location.search);
          openCodex(code);
        }
      }
    } catch (err) {
      if (current === sequence) $("notice").textContent = err.message;
    }
  }
  async function mutate(data, done, messageArea) {
    if (busy) return;
    busy = true;
    ++sequence;
    const feedback = messageArea || document.querySelector("dialog[open] .feedback") || $("notice");
    feedback.textContent = "";
    const buttons = Array.from(document.querySelectorAll("dialog[open] button:enabled"));
    buttons.forEach(b => b.disabled = true);
    try {
      await api(data);
      done?.();
      await refresh();
    } catch (err) {
      const target = feedback.isConnected && !feedback.closest("dialog:not([open])") ? feedback : $("notice");
      target.textContent = err.message;
    } finally {
      buttons.forEach(b => b.disabled = false);
      busy = false;
    }
  }

  const inbox = $("inbox");
  const inboxError = inbox.querySelector(".feedback");
  const prefs = $("preferences");
  const pushButton = $("push-toggle");
  const pushStatus = $("push-status");
  const pushTest = $("push-test");
  const volume = $("chime-volume");
  const hint = $("chime-hint");
  const hintDefault = hint.textContent;
  let audio, lastNotice = 0, pendingTest, testTimer;
  let chimeBuffer, chimeGain, playingChime;
  const soundKey = () => "cf-chime-volume-" + board.me;

  function updateVolume() {
    if (chimeGain) chimeGain.gain.value = Number(volume.value) / 100;
    $("chime-level").textContent = Number(volume.value) ? volume.value + "%" : "Muted";
    $("chime-preview").disabled = !Number(volume.value);
    hint.textContent = hintDefault;
  }
  function readVolume() {
    try { volume.value = localStorage.getItem(soundKey()) ?? "65"; } catch {}
    updateVolume();
  }
  volume.oninput = () => {
    updateVolume();
    try { localStorage.setItem(soundKey(), volume.value); } catch {}
  };
  window.addEventListener("storage", event => {
    if (board && event.key === soundKey()) readVolume();
  });

  function loadChime() {
    chimeBuffer ||= fetch("/audio/cfsong.mp3")
      .then(response => {
        if (!response.ok) throw new Error("Chime unavailable");
        return response.arrayBuffer();
      })
      .then(bytes => audio.decodeAudioData(bytes))
      .catch(error => {
        chimeBuffer = null;
        throw error;
      });
    return chimeBuffer;
  }

  // A browser may require a gesture before it lets this tab play a chime.
  function unlockAudio() {
    if (!board || !Number(volume.value) || audio?.state === "running") return;
    try {
      if (!audio) {
        audio = new AudioContext();
        chimeGain = audio.createGain();
        chimeGain.gain.value = Number(volume.value) / 100;
        chimeGain.connect(audio.destination);
        // Warm the cache on the first gesture. Playback retries failed downloads.
        loadChime().catch(() => {});
      }
      return audio.resume().catch(() => { hint.textContent = "Allow sound for this site, then try Preview."; });
    } catch { hint.textContent = "Audio is unavailable in this browser."; }
  }
  for (const event of ["pointerdown", "keydown", "click"]) {
    document.addEventListener(event, unlockAudio, { capture: true, passive: true });
  }
  volume.onchange = unlockAudio;

  async function strike() {
    if (!Number(volume.value)) return;
    if (!audio || audio.state !== "running") {
      hint.textContent = "Click Preview to enable sound in this tab.";
      return;
    }
    try {
      const buffer = await loadChime();
      if (!board || !Number(volume.value) || audio.state !== "running") return;
      playingChime?.stop();
      const source = audio.createBufferSource();
      source.buffer = buffer;
      source.connect(chimeGain);
      source.onended = () => {
        if (playingChime === source) playingChime = null;
      };
      source.start();
      playingChime = source;
      hint.textContent = hintDefault;
    } catch {
      hint.textContent = "Couldn’t play the board chime. Click Preview to retry.";
    }
  }
  $("chime-preview").onclick = async () => {
    try {
      unlockAudio();
      if (audio?.state === "suspended") await audio.resume();
      strike();
    } catch { hint.textContent = "Allow sound for this site, then try Preview."; }
  };

  function chimeForNotice(id, isSupport) {
    if (!board || !Number.isSafeInteger(id) || id <= lastNotice) return;
    lastNotice = id;
    if (isSupport && supportMuted) return;
    chimeOnce(id, false, isSupport);
  }
  async function chimeOnce(id, test, isSupport = test) {
    if (!Number(volume.value)) return;
    const memberId = board.me;
    if (audio?.state !== "running") {
      // A Roblox test originates outside the browser. Try to resume on receipt.
      // Drop a blocked chime instead of replaying it on a later unrelated click.
      await Promise.race([unlockAudio(), new Promise(resolve => setTimeout(resolve, 1500))]);
      if (!board || board.me !== memberId || (isSupport && supportMuted)) return;
      if (audio?.state !== "running") {
        hint.textContent = "Click Preview to enable sound in this tab.";
        if (isSupport && support.open) supportStatus.textContent = "Alert received. Open Notification settings and click Preview to enable sound.";
        return;
      }
    }
    // Coalesce push and polling, including when the same board is open in multiple tabs.
    const prefix = test ? "cf-support-test-" : "cf-chimed-";
    const key = prefix + board.me;
    const playOnce = () => {
      if (!board || key !== prefix + board.me || !Number(volume.value) || (isSupport && supportMuted)) return;
      try {
        const previous = localStorage.getItem(key);
        if (test ? previous === id : Number(previous) >= id) return;
        localStorage.setItem(key, String(id));
      } catch {}
      strike();
    };
    if (navigator.locks) navigator.locks.request(key, playOnce).catch(() => {});
    else playOnce();
  }
  navigator.serviceWorker?.addEventListener("message", event => {
    const data = event.data;
    if (!board || data?.type !== "cf-board-push") return;
    if (data.kind === "test") {
      if (data.supportTest && data.testId) {
        if (!supportMuted) chimeOnce(data.testId, true);
        return;
      }
      if (!pendingTest || data.testId !== pendingTest) return;
      clearTimeout(testTimer);
      pendingTest = null;
      strike();
      pushStatus.textContent = data.shown ? "Test received on this device." :
        "Test received, but the browser couldn’t show a banner. Check notification permissions.";
    } else {
      chimeForNotice(data.notice, data.kind === "support");
      if (data.kind === "support") pollCalls();
      sync();
    }
  });
  let inboxSequence = 0;
  function setUnread(count) {
    $("unread").hidden = !count;
    $("unread").textContent = count > 99 ? "99+" : count;
    $("alerts").setAttribute("aria-label", count ? "Notifications, " + count + " unread" : "Notifications");
  }
  function showCard(id) {
    inbox.close();
    $("search").value = $("filter").value = "";
    $("mine").setAttribute("aria-pressed","false");
    $("flagged").setAttribute("aria-pressed","false");
    render();
    const card = $("card-" + id);
    if (!card) {
      $("notice").textContent = "This card is no longer available.";
      return;
    }
    conversations.get(id).expand(true);
    card.querySelector(".card").focus({ preventScroll: true });
    card.scrollIntoView({ block: "center", inline: "center" });
  }
  function openFromLink() {
    const query = new URLSearchParams(location.search);
    const id = Number(query.get("card"));
    const notice = Number(query.get("notice"));
    if (Number.isSafeInteger(id) && id > 0) {
      showCard(id);
      if (notice) markRead(notice);
    } else if (query.has("support")) {
      openSupport();
      if (notice) markRead(notice);
    } else if (query.has("inbox")) $("alerts").click();
  }
  async function markRead(id, all = false) {
    try {
      await api({ action: "mark_read", id, all });
      await refresh();
    } catch (err) { (inbox.open ? inboxError : $("notice")).textContent = err.message; }
  }
  async function loadInbox(initial = false) {
    const request = ++inboxSequence;
    try {
      const data = await api({ action: "inbox" });
      if (!inbox.open || request !== inboxSequence) return;
      if (initial || prefs.querySelector("button").disabled) {
        for (const key of ["assignments","replies","changes"]) prefs.elements[key].checked = data[key];
        prefs.querySelector("button").disabled = false;
      }
      $("mark-all").disabled = !board.unread || !data.items.length;
      $("mark-all").onclick = () => markRead(data.items[0].id, true);
      const items = data.items.map(item => {
        const row = button("", "inbox-item", () => {
          if (item.kind === "support") openSupport();
          else showCard(item.card_id);
          if (!item.is_read) markRead(item.id);
        });
        row.classList.toggle("unread", !item.is_read);
        const stamp = new Date(item.created_at).toLocaleString(undefined, { dateStyle:"medium", timeStyle:"short" });
        row.append(node("small", item.detail + " · " + stamp), node("span", item.kind === "support" ? "View support calls" : "#" + item.card_id + " " + item.title));
        return row;
      });
      $("inbox-list").replaceChildren(...(items.length ? items : [node("small","No notifications yet.")]));
    } catch (err) { inboxError.textContent = err.message; }
  }
  const audit=$("audit-log"), entries=$("audit-entries"), more=$("audit-more");
  const auditStatus=$("audit-status"), query=$("audit-query"), kind=$("audit-kind"), days=$("audit-days");
  const formatBalance=new Intl.NumberFormat(undefined,{maximumFractionDigits:6});
  let auditSequence=0, cursor=null, filters;
  function auditRow(e) {
    const row=node("details"), summary=node("summary"), copy=node("div",null,"audit-copy");
    const date=new Date(e.at), time=node("time",date.toLocaleString(undefined,{month:"short",day:"numeric",hour:"numeric",minute:"2-digit",second:"2-digit"}));
    time.dateTime=date.toISOString();
    const who=e.name ? "@"+e.name : "User "+e.actor;
    const target=e.targetName ? "@"+e.targetName : e.target;
    const action=e.kind==="command" ? ";"+e.action : e.action;
    const title=[who,action,e.amount ?? e.argument].filter(x=>x!=null).join(" ");
    copy.append(node("strong",title+(target ? " → "+target : "")));
    const state=e.state[0].toUpperCase()+e.state.slice(1);
    const meta=node("small",[e.role,e.issue,e.channel,state,e.chatReady===undefined ? "" : e.chatReady ? "Chat available" : "Chat unavailable"].filter(Boolean).join(" · "));
    if (["failed","denied","invalid","unavailable"].includes(e.state)) meta.className="audit-problem";
    copy.append(meta);
    if (e.message) copy.append(node("p",e.message));
    for (const field of ["money","lp"]) {
      const start=e[field+"Before"], end=e[field+"After"];
      if (start==null || end==null) continue;
      const delta=end-start, fmt=n=>formatBalance.format(n);
      copy.append(node("p",(field==="money"?"Money  ":"LP  ")+fmt(start)+" → "+fmt(end)+
        " ("+(delta>0?"+":"")+fmt(delta)+")","audit-"+field));
    }
    summary.append(time,node("span",e.kind,"audit-kind "+e.kind),copy);
    const extra=node("div",null,"audit-extra");
    for (const [label,id] of [["Actor",e.actor],["Target",e.target],["World owner",e.owner],["Place",e.place],["Session",e.session],["Call",e.ticket]]) {
      if (id) extra.append(node("small",label+" · "+id));
    }
    for (const [label,id] of [["Same actor","actor:"+e.actor],["Same call",e.ticket],["Same session",e.session]]) {
      if (id) extra.append(button(label,"",()=>{query.value=id;kind.value="all";loadAudit();}));
    }
    row.append(summary,extra);
    return row;
  }
  async function loadAudit(older=false) {
    if (!audit.open || !board?.owner || (older && !cursor)) return;
    const seq=++auditSequence;
    if (!older) {
      filters={kind:kind.value,search:query.value.trim(),days:Number(days.value)};
      entries.replaceChildren();
      cursor=null;
    }
    more.hidden=true;
    auditStatus.textContent="Loading activity…";
    try {
      const page=await api({action:"moderator_audit",...filters,cursor});
      if (seq!==auditSequence || !audit.open || !board?.owner) return;
      entries.append(...page.events.map(auditRow));
      if (!older) entries.scrollTop=0;
      cursor=page.cursor;
      const count=entries.childElementCount;
      auditStatus.textContent=count+" event"+(count===1?"":"s")+" shown · Newest first";
      if (!count) entries.append(node("p","No activity matches these filters.","audit-empty"));
      more.hidden=!cursor;
    } catch (err) {
      if (seq!==auditSequence) return;
      if (err.status===403 || err.status===401) { audit.close(); $("audit-open").hidden=true; }
      else { auditStatus.textContent=err.message; more.hidden=!cursor; }
    }
  }
  $("audit-open").onclick=()=>{if (board?.owner) {audit.showModal();loadAudit();}};
  $("audit-filters").onsubmit=event=>{event.preventDefault();loadAudit();};
  kind.onchange=days.onchange=()=>loadAudit();
  $("audit-clear").onclick=()=>{$("audit-filters").reset();loadAudit();};
  more.onclick=()=>loadAudit(true);
  audit.addEventListener("close",()=>{
    ++auditSequence;
    cursor=filters=null;
    entries.replaceChildren();
    auditStatus.textContent="";
    $("audit-filters").reset();
  });
  const support = $("support-menu"), supportStatus = $("support-status");
  const supportMuteKey = () => "cf-support-muted-" + board.me;
  let supportBusy = false, onDuty = false, supportMuted = false;
  function readSupportSound() {
    try { supportMuted = localStorage.getItem(supportMuteKey()) === "yes"; } catch {}
    $("support-sound").textContent = supportMuted ? "Sound off" : "Sound on";
    $("support-sound").setAttribute("aria-pressed", String(!supportMuted));
  }
  $("support-sound").onclick = () => {
    supportMuted = !supportMuted;
    try { localStorage.setItem(supportMuteKey(), supportMuted ? "yes" : "no"); } catch {}
    readSupportSound();
    if (!supportMuted) {
      if (Number(volume.value)) { unlockAudio(); strike(); }
      else supportStatus.textContent = "Raise the board chime volume in Notification settings to hear calls.";
    }
  };
  window.addEventListener("storage", event => {
    if (board && event.key === supportMuteKey()) readSupportSound();
  });
  let callExpiry;
  function renderCalls(data) {
    clearTimeout(callExpiry);
    $("support-open").hidden = $("support-linked").hidden = !data.linked;
    $("support-link").hidden = Boolean(data.linked);
    const list = $("call-list");
    if (!data.linked) { list.replaceChildren(); return; }
    $("linked-account").textContent = "Alerts linked to " + name(member(board.me)) + " · Tests go to your registered devices.";
    onDuty = data.remaining > 0;
    $("support-duty").textContent = onDuty ? "Go off duty" : "Go on duty";
    $("shift-state").classList.toggle("active",onDuty);
    $("shift-state").textContent = onDuty ? "On duty" : "Off duty";
    $("shift-time").textContent = onDuty
      ? Math.ceil(data.remaining / 60) + " min left · " + data.calls.length + " waiting"
      : "Shifts last two hours, even if you leave.";
    if (!data.calls.length) {
      list.replaceChildren(node("small", onDuty ? "No calls waiting. New requests appear here automatically."
        : "Go on duty to see requests and receive alerts."));
      return;
    }
    // Keep focused links in place as the wait times update.
    const rows = new Map([...list.children].map(row => [row.dataset.ticket, row]));
    data.calls.forEach(({ticket, issue, age}, index) => {
      let row = rows.get(ticket);
      if (!row) {
        row = node("div",null,"bar");
        row.dataset.ticket = ticket;
        const details = node("div"), link = node("a","Open in Roblox ↗","primary");
        details.append(node("strong",issue),node("small"));
        link.href = "https://www.roblox.com/games/start?placeId=81191898958807&launchData=" + encodeURIComponent("cf-support-" + ticket);
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        row.append(details,link);
      }
      row.querySelector("small").textContent = Math.floor(age/60) + "m " + String(age%60).padStart(2,"0") + "s waiting · Accept in game";
      if (list.children[index] !== row) list.insertBefore(row,list.children[index] || null);
      rows.delete(ticket);
    });
    rows.forEach(row => row.remove());
    // Remove expired links between polls, even if the next refresh stalls.
    const started = Date.now();
    const seconds = Math.min(...data.calls.map(call => 600 - call.age));
    callExpiry = setTimeout(() => {
      if (!support.open || !board) return;
      const elapsed = Math.max(seconds, Math.floor((Date.now() - started) / 1000));
      const calls = data.calls.map(call => ({ ...call, age: call.age + elapsed })).filter(call => call.age < 600);
      renderCalls({ ...data, calls, remaining: Math.max(0, data.remaining - elapsed) });
    }, Math.max(0, seconds * 1000));
  }
  const testResults = {
    sent:"Test sent. Check your registered devices.", partial:"Some devices missed the test. Check notification settings.",
    disabled:"Turn on notifications in Notification settings first.", cooldown:"Wait 10 seconds between tests.",
    changed:"The linked account changed. Check your link.", ineligible:"Check your account’s board access."
  };
  async function supportRequest(action = "support_menu", silent = false) {
    if (!board || supportBusy || !support.open) return;
    supportBusy = true;
    const input = $("support-code"), code = input.value.trim();
    const controls = support.querySelectorAll("button:not(.close):not(#support-settings):not(#support-sound)");
    if (!silent) {
      controls.forEach(button => button.disabled = true);
      supportStatus.textContent = action === "support_test" ? "Sending test…" : "Checking…";
    }
    try {
      let data = await api({ action, code:action === "support_link" ? code : undefined,
        onDuty:action === "support_duty" ? !onDuty : undefined });
      if (action === "support_link") {
        input.value = "";
        data = await api({action:"support_menu"});
      }
      if (!board || !support.open) return;
      if (action === "support_test") {
        supportStatus.textContent = testResults[data.test] || "Couldn’t send the test. Try again shortly.";
        if (data.linked) return;
      } else if (!silent || supportStatus.dataset.stale) supportStatus.textContent = "";
      delete supportStatus.dataset.stale;
      renderCalls(data);
    } catch (err) {
      supportStatus.textContent = err.message;
      if (silent || action === "support_menu") {
        supportStatus.dataset.stale = "1";
        $("support-linked").hidden = true;
      }
    } finally {
      supportBusy = false;
      controls.forEach(button => button.disabled = false);
    }
  }
  function openSupport() {
    inbox.close();
    support.showModal();
    readSupportSound();
    supportRequest();
  }
  $("support-open").onclick = $("support-manage").onclick = openSupport;
  $("support-settings").onclick = () => { support.close(); $("alerts").click(); };
  $("support-link").onsubmit = event => { event.preventDefault(); supportRequest("support_link"); };
  $("support-unlink").onclick = () => supportRequest("support_unlink");
  $("support-test").onclick = () => supportRequest("support_test");
  $("support-duty").onclick = () => supportRequest("support_duty");
  support.addEventListener("close", () => {
    clearTimeout(callExpiry);
    $("support-code").value = "";
    $("support-linked").hidden = $("support-link").hidden = true;
    $("call-list").replaceChildren();
  });
  let lastActivity = Date.now();
  const idle = () => Date.now() - lastActivity >= 5 * 60 * 1000;
  const pollCalls = () => { if (support.open && !document.hidden && (onDuty || !idle())) supportRequest("support_menu",true); };
  setInterval(pollCalls,10000);
  document.addEventListener("visibilitychange",pollCalls);
  prefs.onsubmit = async event => {
    event.preventDefault();
    inboxError.textContent = "";
    try {
      await api({ action: "preferences", assignments: prefs.elements.assignments.checked,
        replies: prefs.elements.replies.checked, changes: prefs.elements.changes.checked });
      $("preferences-status").textContent = "Saved";
    } catch (err) { inboxError.textContent = err.message; }
  };
  async function preparePush() {
    clearTimeout(testTimer);
    pendingTest = null;
    pushTest.hidden = true;
    pushButton.disabled = true;
    pushButton.textContent = "Checking…";
    pushStatus.textContent = "";
    const appleMobile = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
      (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    if (appleMobile && !navigator.standalone && !matchMedia("(display-mode: standalone)").matches) {
      pushButton.textContent = "Home Screen required";
      pushStatus.textContent = "Use Share → Add to Home Screen. Open CF Board from there to turn on notifications.";
      return;
    }
    if (!("serviceWorker" in navigator && "PushManager" in window && "Notification" in window)) {
      pushButton.textContent = "Unavailable";
      pushStatus.textContent = "This browser supports the board inbox only.";
      return;
    }
    try {
      await navigator.serviceWorker.register("/board-sw.js", { scope: "/board" });
      const registration = await navigator.serviceWorker.ready;
      const manager = registration.pushManager;
      const existing = await manager.getSubscription();
      const { active, publicKey } = await api({ action: "push_config", endpoint: existing?.endpoint });
      const keyBytes = Uint8Array.from(atob(publicKey.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
      pushButton.textContent = active ? "Turn off" : "Turn on";
      pushButton.disabled = !active && Notification.permission === "denied";
      pushStatus.textContent = pushButton.disabled ? "Allow notifications for this site in your browser settings first."
        : active ? "Device alerts are on. Card titles and replies stay private."
        : "Get alerts even when the board tab is closed.";
      pushTest.hidden = !active;
      pushTest.disabled = false;
      pushTest.onclick = async () => {
        if (!active) return;
        pushTest.disabled = pushButton.disabled = true;
        pushStatus.textContent = "Sending test…";
        try {
          clearTimeout(testTimer);
          const testId = pendingTest = crypto.randomUUID();
          await api({ action: "test_push", endpoint: existing.endpoint, testId });
          if (pendingTest === testId) {
            pushStatus.textContent = "Waiting for this browser to receive the test…";
            testTimer = setTimeout(() => {
              if (pendingTest === testId) pushStatus.textContent = "No receipt yet. Check notification permissions or try Preview to test sound separately.";
            }, 12000);
          }
        } catch (err) {
          pendingTest = null;
          if (err.status === 410) await preparePush();
          pushStatus.textContent = err.message;
        } finally {
          pushTest.disabled = false;
          if (!pushTest.hidden) pushButton.disabled = false;
        }
      };
      pushButton.onclick = async () => {
        pushTest.disabled = pushButton.disabled = true;
        try {
          if (active) {
            await api({ action: "unsubscribe", endpoint: existing.endpoint });
            await existing.unsubscribe();
          } else {
            const sub = await manager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes });
            const { endpoint, keys } = sub.toJSON();
            await api({ action: "subscribe", endpoint, keys });
          }
          await preparePush();
        } catch (err) {
          pushStatus.textContent = err.name === "NotAllowedError"
            ? "Notifications weren’t allowed. Check this site’s permissions and try again." : err.message;
          pushTest.disabled = pushButton.disabled = false;
        }
      };
    } catch (err) {
      pushButton.textContent = "Retry";
      pushButton.onclick = preparePush;
      pushButton.disabled = false;
      pushStatus.textContent = err.message;
    }
  }
  $("alerts").onclick = () => {
    inboxError.textContent = $("preferences-status").textContent = "";
    $("inbox-list").replaceChildren(node("small", "Loading…"));
    $("mark-all").disabled = prefs.querySelector("button").disabled = true;
    inbox.showModal();
    loadInbox(true);
    preparePush();
  };

  function resultBadge(kind) {
    const labels = { fixed: "✓ Verified fixed", broken: "Still broken", passed: "✓ Works as expected" };
    return node("span", labels[kind], "test-result " + kind);
  }

  function makeCard(card) {
    const el = button("", "card", () => edit(card));
    const meta = node("span", null, "meta");
    meta.append(badge(card.category, options("category").find(o => o.name === card.category)?.color), node("span", "#" + card.id));
    if (card.flagged) meta.append(node("span","⚑ Flagged","flag-badge"));
    if (card.discord_url) meta.append(node("span","Discord","discord-badge"));
    el.append(meta, node("strong", card.title));
    if (card.description) el.append(node("span", card.description, "preview"));
    if (card.verdict) el.append(resultBadge(card.verdict));
    const footer = node("span", null, "meta");
    const assigned = member(card.assignee);
    const who = node("span", null, "who");
    if (assigned) who.append(avatar(assigned));
    who.append(node("b", assigned ? name(assigned) : "Unassigned"));
    if (card.targets.length) {
      const list = recipients(card);
      who.classList.add("group-name");
      who.textContent = groupName(card) + " (" + list.length + ")";
      who.title = list.map(name).join(", ") || "No matches yet";
    }
    const priority = node("span", card.priority + " priority");
    priority.style.color = options("priority").find(o => o.name === card.priority)?.color || "";
    footer.append(priority, who);
    el.append(footer);
    el.draggable = true;
    el.ondragstart = event => {
      dragging = card;
      event.dataTransfer.setData("text/plain", String(card.id));
      event.dataTransfer.effectAllowed = "move";
    };
    el.ondragend = () => {
      dragging = null;
      document.querySelectorAll(".over").forEach(lane => lane.classList.remove("over"));
    };
    const container = node("article", null, "card-shell");
    container.id = "card-" + card.id;
    container.append(el, discussion(card));
    return container;
  }
  const lanes = $("lanes");
  function columnStep() {
    return lanes.firstElementChild.getBoundingClientRect().width + parseFloat(getComputedStyle(lanes).columnGap);
  }
  function updateScrollControls() {
    const max = lanes.scrollWidth - lanes.clientWidth;
    $("scroll-controls").hidden = max <= 1;
    if (max <= 1) return;
    const step = columnStep();
    const first = Math.round(lanes.scrollLeft / step);
    const visible = Number(getComputedStyle(lanes).getPropertyValue("--visible"));
    $("column-range").textContent = (first + 1) + "–" + Math.min(first + visible, lanes.childElementCount) +
      " of " + lanes.childElementCount;
    $("scroll-left").disabled = lanes.scrollLeft <= 1;
    $("scroll-right").disabled = lanes.scrollLeft >= max - 1;
  }
  function scrollColumns(direction) {
    const step = columnStep();
    lanes.scrollTo({ left: (Math.round(lanes.scrollLeft / step) + direction) * step,
      behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
  }
  $("scroll-left").onclick = () => scrollColumns(-1);
  $("scroll-right").onclick = () => scrollColumns(1);
  lanes.addEventListener("scroll", updateScrollControls);
  new ResizeObserver(updateScrollControls).observe(lanes);

  function render() {
    if (!board) return;
    const term = $("search").value.trim().toLowerCase();
    const filter = $("filter").value;
    const mine = $("mine").getAttribute("aria-pressed") === "true";
    const cards = board.cards.filter(c =>
      ($("flagged").getAttribute("aria-pressed") !== "true" || c.flagged) &&
      (!filter || c.category === filter) && (!mine || matches(c, member(board.me))) &&
      [c.title, c.description, c.discord_url, "#" + c.id, c.category, c.priority, groupName(c), ...recipients(c).map(name)].join(" ").toLowerCase().includes(term)
    );
    $("summary").textContent = cards.length + " of " + board.cards.length + " cards";
    $("team").textContent = "Team (" + board.members.length + ")";
    $("labels").hidden = $("columns").hidden = !board.manager;
    const focus = lanes.contains(document.activeElement) ? document.activeElement : null;
    const ids = new Set(board.cards.map(c => c.id));
    for (const id of conversations.keys()) if (!ids.has(id)) conversations.delete(id);
    lanes.replaceChildren(...board.columns.map(({name: status, color, description}) => {
      const lane = node("section", null, "lane");
      lane.style.setProperty("--dot", color);
      const list = cards.filter(c => c.status === status);
      const head = node("div", null, "lane-head");
      const add = button("+", "add", () => edit(null, status));
      add.setAttribute("aria-label", "New card in " + status);
      head.append(node("h2", status), node("span", list.length, "count"), add);
      lane.append(head);
      if (description) lane.append(node("p", description, "lane-description"));
      lane.append(...list.map(makeCard));
      if (!list.length) lane.append(button("＋ Add card", "empty", () => edit(null, status)));
      lane.ondragover = event => {
        if (!dragging || busy) return;
        event.preventDefault();
        lane.classList.add("over");
      };
      lane.ondragleave = event => { if (!lane.contains(event.relatedTarget)) lane.classList.remove("over"); };
      lane.ondrop = event => {
        event.preventDefault();
        lane.classList.remove("over");
        if (dragging && dragging.status !== status) {
          mutate({ ...dragging, action: "update", status,
            assignee: member(dragging.assignee)?.id || null });
        }
        dragging = null;
      };
      return lane;
    }));
    if (focus?.isConnected) focus.focus({ preventScroll: true });
    updateScrollControls();
  }
  const options = kind => board.options.filter(o => o.kind === kind);
  const labelById = id => board.options.find(o => o.id === id);
  function badge(text, color, cls = "") {
    const el = node("span", text, "tag " + cls);
    el.style.setProperty("--tag", color || "#bbb");
    return el;
  }
  function choices(container, kind, selected, available = options(kind)) {
    const list = available.map(option => {
      const label = node("label");
      label.style.setProperty("--tag", option.color);
      const box = node("input");
      box.type = "checkbox";
      box.value = option.id;
      box.checked = selected.includes(option.id);
      const access = staffAccess[option.staff_role];
      label.append(box, access && access !== option.name ? option.name + " · " + access : option.name);
      return label;
    });
    if (!list.length && container !== "requirements") list.push(node("small", "Add options in Labels on the board."));
    $(container).replaceChildren(...list);
  }
  const checked = container => Array.from($(container).querySelectorAll(":checked"), el => Number(el.value));
  const matches = (card, person) => !!person && (card.targets.length
    ? card.targets.every(id => person.labels.includes(id)) : card.assignee === person.id);
  const recipients = card => board.members.filter(m => matches(card, m));
  const groupName = card => card.targets.map(labelById).filter(Boolean)
    .sort((a,b) => Number(b.kind === "team") - Number(a.kind === "team")).map(o => o.name).join(" + ");

  function updateFilter(previous) {
    const prior = previous?.options.find(o => o.kind === "category" && o.name === $("filter").value);
    $("filter").replaceChildren(new Option("All categories", ""), ...options("category").map(o => new Option(o.name)));
    $("filter").value = labelById(prior?.id)?.name || "";
  }
  function setCardChoices(category, priority, assignment, tags) {
    for (const [kind, value] of [["category",category],["priority",priority]]) {
      const select = fields[kind];
      select.replaceChildren(...options(kind).map(o => new Option(o.name)));
      if (value != null) select.value = value;
    }
    const groups = node("optgroup");
    groups.label = "Team categories";
    groups.append(...options("team").map(o => new Option(o.name, "team:" + o.id)));
    if (options("tag").length) groups.append(new Option("By tags across teams", "tagged"));
    const people = node("optgroup");
    people.label = "Individuals";
    people.append(...board.members.map(m => new Option(name(m), m.id)));
    fields.assignee.replaceChildren(new Option("Unassigned",""), groups, people);
    fields.assignee.value = assignment;
    choices("requirements", "tag", tags);
    previewGroup();
  }
  function syncCardChoices(previous) {
    const current = kind => {
      const old = previous.options.find(o => o.kind === kind && o.name === fields[kind].value);
      return labelById(old?.id)?.name || "";
    };
    const tags = checked("requirements");
    setCardChoices(current("category"), current("priority"), fields.assignee.value, tags);
    if (fields.assignee.selectedIndex < 0 || tags.some(id => !labelById(id))) {
      fields.assignee.selectedIndex = -1;
      previewGroup();
      form.querySelector(".feedback").textContent = "The assignment options changed. Choose who should receive this card.";
    }
  }
  function assignmentRule() {
    const choice = fields.assignee.value;
    if (choice.startsWith("team:")) return { assignee: null, targets: [Number(choice.slice(5)), ...checked("requirements")] };
    if (choice === "tagged") return { assignee: null, targets: checked("requirements") };
    return { assignee: choice || null, targets: [] };
  }
  function previewGroup() {
    const choice = fields.assignee.value;
    const byTag = choice === "tagged";
    $("group").hidden = !byTag && !choice.startsWith("team:");
    if ($("group").hidden) return;
    $("tag-hint").textContent = byTag ? "Choose one or more tags. Members must have all of them."
      : options("tag").length ? "Everyone in this category, limited to members with all selected tags." : "Everyone in this category.";
    const rule = assignmentRule();
    const list = recipients(rule);
    $("matches").classList.toggle("empty-match", !list.length);
    $("matches").textContent = !rule.targets.length ? "Select at least one tag." :
      list.length ? list.length + (list.length === 1 ? " match · " : " matches · ") + list.map(name).join(", ")
      : "No matches yet. This card will go to members when they match.";
  }
  fields.assignee.onchange = $("requirements").onchange = previewGroup;

  let editingLabel, editingMember;
  function resetLabel(option = null) {
    editingLabel = option;
    $("label-name").value = option?.name || "";
    $("label-color").value = option?.color || "#8fc2ff";
    $("label-cancel").hidden = !option;
    $("label-submit").textContent = option ? "Save changes" : $("label-kind").value === "role" ? "Add role" : "Add label";
    $("label-form").querySelector(".feedback").textContent = "";
  }
  const staffAccess = { owner: "Owner", admin: "Admin", wiki_editor: "Wiki Editor" };
  const canManageRole = key => !key || key === "wiki_editor" || board.owner;
  function renderLabels() {
    const kind = $("label-kind").value;
    $("label-help").textContent = {
      team: "Group people in Team, then assign cards to a whole category.",
      tag: "Give members tags in Team to narrow assignments by device, equipment or skills.",
      role: "All roles include board access. Staff permissions stay with a role when renamed. Reassign members before deleting a role.",
      category: "These labels appear on cards and in the category filter.",
      priority: "Choose how to describe and color the urgency of a card."
    }[kind];
    const list = options(kind);
    const missing = kind === "role" ? ["wiki_editor", "admin"].filter(key =>
      canManageRole(key) && !list.some(o => o.staff_role === key)) : [];
    $("restore-roles").replaceChildren(...missing.map(key => button("Restore " + staffAccess[key], "", () => {
      mutate({ action: "restore_staff_role", staffRole: key }, () => resetLabel(), $("label-form").querySelector(".feedback"));
    })));
    $("label-list").replaceChildren(...list.map(option => {
      const row = node("div", null, "column-row");
      const dot = node("span", null, "column-dot");
      dot.style.backgroundColor = option.color;
      const remove = button("Delete", "delete-column", () => {
        if (confirm("Delete “" + option.name + "”?")) {
          mutate({ action: "delete_option", ...option }, () => resetLabel(), $("label-form").querySelector(".feedback"));
        }
      });
      const key = option.staff_role;
      remove.disabled = (list.length === 1 && ["category", "priority"].includes(kind)) ||
        (kind === "role" && !key && list.filter(o => !o.staff_role).length === 1);
      const title = node("strong", option.name);
      if (key) title.append(node("small", staffAccess[key] + " permissions" + (key === "owner" ? " · Protected" : "")));
      row.append(dot, title);
      if (canManageRole(key)) {
        row.append(button("Edit", "", () => {
          resetLabel(option);
          $("label-name").focus();
        }));
        if (key !== "owner") row.append(remove);
      }
      return row;
    }));
  }
  $("label-kind").onchange = () => { resetLabel(); renderLabels(); };
  function openLabels() {
    $("label-kind").onchange();
    $("label-dialog").showModal();
  }
  $("labels").onclick = openLabels;
  $("manage-roles").onclick = () => {
    $("label-kind").value = "role";
    openLabels();
  };
  $("label-cancel").onclick = () => resetLabel();
  $("label-form").onsubmit = event => {
    event.preventDefault();
    mutate({ action: editingLabel ? "edit_option" : "add_option", id: editingLabel?.id, version: editingLabel?.version,
      kind: $("label-kind").value, name: $("label-name").value, color: $("label-color").value }, () => resetLabel(), $("label-form").querySelector(".feedback"));
  };
  function editMembership(m) {
    editingMember = m;
    $("membership-title").textContent = name(m);
    $("membership").querySelector(".feedback").textContent = "";
    choices("member-teams", "team", m.labels);
    choices("member-tags", "tag", m.labels);
    $("membership").showModal();
  }
  $("membership-cancel").onclick = () => $("membership").close();
  $("membership-form").onsubmit = event => {
    event.preventDefault();
    mutate({ action: "label_member", id: editingMember.id, version: editingMember.labelsVersion,
      labels: [...checked("member-teams"), ...checked("member-tags")] },
      () => $("membership").close(), $("membership").querySelector(".feedback"));
  };
  // Keep each thread's DOM (including unsent text) across filters, moves and polling.
  const conversations = new Map();
  function discussion(card) {
    let view = conversations.get(card.id);
    if (!view) {
      view = createThread(card.id);
      conversations.set(card.id, view);
    }
    view.update(card);
    return view.root;
  }
  function createThread(id) {
    const root = $("thread-template").content.firstElementChild.cloneNode(true);
    const get = selector => root.querySelector(selector);
    const panel = get(".thread");
    const toggle = get(".reply-toggle");
    const composer = get("form");
    const text = get("textarea");
    const type = get("select");
    const feedback = get(".feedback");
    const older = get(".older");
    const list = get(".replies");
    panel.id = "thread-" + id;
    toggle.setAttribute("aria-controls", panel.id);
    toggle.title = "Show replies";
    let revision, count, request = 0, loaded;
    function makeReply(reply) {
      const item = node("article", null, "reply");
      const header = node("div", null, "bar");
      const author = reply.codex_reply ? "Codex · Assistant" : reply.username ? "@" + reply.username : "Former member";
      const date = new Date(reply.created_at);
      const time = node("time", date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }));
      time.dateTime = date.toISOString();
      header.append(node("strong", author), time);
      if (board.manager || reply.author === board.me) {
        header.append(button("Delete", "remove-reply", () => {
          if (confirm("Delete this reply?")) mutate({ action: "remove_reply", cardId: id, replyId: reply.id }, null, feedback);
        }));
      }
      item.append(header);
      if (reply.kind !== "comment") item.append(resultBadge(reply.kind));
      if (reply.message) item.append(node("p", reply.message));
      return item;
    }
    async function load(before) {
      const current = ++request;
      older.hidden = true;
      if (!before) {
        loaded = revision;
        list.replaceChildren(node("small", count ? "Loading replies…" : "No replies yet."));
        if (!count) return;
      }
      try {
        const { replies, more } = await api({ action: "list_replies", cardId: id, before });
        if (current !== request || !board) return;
        if (!before) list.replaceChildren();
        list.append(...replies.map(makeReply));
        older.hidden = !more;
        older.textContent = "Show older replies";
        older.onclick = () => load(replies.at(-1)?.id);
      } catch (err) {
        if (current !== request) return;
        if (!before) list.replaceChildren(node("small", err.message));
        older.hidden = false;
        older.textContent = "Retry loading replies";
        older.onclick = () => load(before);
      }
    }
    function expand(open) {
      panel.hidden = !open;
      toggle.setAttribute("aria-expanded", String(open));
      toggle.title = open ? "Hide replies" : "Show replies";
      if (open && loaded !== revision) load();
    }
    function update(card) {
      count = card.reply_count || 0;
      revision = [card.last_reply, count, board.manager].join("/");
      toggle.querySelector("span").textContent = count + (count === 1 ? " reply" : " replies");
      if (!panel.hidden && loaded !== revision) load();
    }
    toggle.onclick = () => expand(panel.hidden);
    get(".reply-start").onclick = () => {
      composer.hidden = false;
      expand(true);
      text.focus();
    };
    composer.onsubmit = async event => {
      event.preventDefault();
      if (busy) return;
      const message = text.value.trim();
      if (!message && type.value === "comment") {
        feedback.textContent = "Write a reply or choose a test result.";
        text.focus();
        return;
      }
      const post = get("button[type=submit]");
      text.disabled = type.disabled = post.disabled = true;
      try {
        await mutate({ action: "reply", cardId: id, kind: type.value, message }, () => {
          composer.reset();
          composer.hidden = true;
          toggle.focus({ preventScroll: true });
        }, feedback);
      } finally { text.disabled = type.disabled = post.disabled = false; }
    };
    return { root, update, expand };
  }
  $("editor").addEventListener("close", () => { editing = null; });
  function edit(card, status = board.columns[0].name) {
    if (busy) return;
    editing = card;
    const creator = card && member(card.creator);
    $("card-title").textContent = card ? "Card #" + card.id : "New card";
    fields.flagged.checked = !!card?.flagged;
    fields.discord_url.value = card?.discord_url || "";
    syncSource();
    $("byline").textContent = card ? (card.codex_created ? "Created by Codex · " : creator ? "Created by " + name(creator) + " · " : "") +
      (card.codex_edited ? "Updated by Codex · " : "Updated ") + new Date(card.updated_at).toLocaleString() : "";
    form.querySelector(".feedback").textContent = "";
    $("remove").hidden = !card;
    fields.title.value = card?.title || "";
    fields.description.value = card?.description || "";
    const team = card?.targets.map(labelById).find(o => o?.kind === "team");
    const assignment = team ? "team:" + team.id : card?.targets.length ? "tagged" :
      card ? member(card.assignee)?.id || "" : $("mine").getAttribute("aria-pressed") === "true" ? board.me : "";
    setCardChoices(card?.category || $("filter").value || options("category").find(o => o.name === "Task")?.name,
      card?.priority || options("priority").find(o => o.name === "Normal")?.name, assignment, card?.targets || []);
    fields.status.required = true;
    fields.status.value = card?.status || status;
    $("editor").showModal();
  }
  function syncSource() {
    const link = $("source-link");
    const url = fields.discord_url.value.trim();
    link.hidden = !/^https:\/\/(?:(?:canary|ptb|www)\.)?discord(?:app)?\.com\/channels\/\d{15,20}\/\d{15,20}\/\d{15,20}\/?(?:[?#].*)?$/i.test(url);
    if (link.hidden) link.removeAttribute("href");
    else link.href = url;
  }
  fields.discord_url.oninput = syncSource;
  form.onsubmit = event => {
    event.preventDefault();
    const data = { ...Object.fromEntries(new FormData(form)), ...assignmentRule(), flagged: fields.flagged.checked };
    if (fields.assignee.selectedIndex < 0 || (fields.assignee.value === "tagged" && !data.targets.length)) {
      form.querySelector(".feedback").textContent = "Choose an assignment or select at least one member tag.";
      return;
    }
    mutate({ ...data, action: editing ? "update" : "create", id: editing?.id, version: editing?.version }, () => {
      $("editor").close();
      $("search").value = "";
      if (!data.flagged) $("flagged").setAttribute("aria-pressed","false");
      if ($("filter").value !== data.category) $("filter").value = "";
      if (!matches(data, member(board.me))) $("mine").setAttribute("aria-pressed","false");
    });
  };
  $("remove").onclick = () => {
    if (editing && confirm("Delete card #" + editing.id + " and its replies permanently?")) {
      mutate({ action: "delete", id: editing.id, version: editing.version }, () => $("editor").close());
    }
  };
  const columnForm = $("column-form");
  let selectedColumn;
  function showColumnForm(column = null, deleting = false) {
    selectedColumn = column;
    columnForm.querySelector(".feedback").textContent = "";
    $("column-title").textContent = deleting ? "Delete column?" : column ? "Edit column" : "Manage columns";
    $("column-order").hidden = !!column;
    $("column-details").hidden = $("column-name").disabled = deleting;
    $("column-removal").hidden = !deleting;
    $("column-cancel").hidden = !column;
    $("column-name").value = column?.name || "";
    $("column-description").value = column?.description || "";
    $("dot-color").value = column?.color || "#c5a7ff";
    $("column-submit").textContent = deleting ? "Delete column" : column ? "Save changes" : "Add column";
    $("move-target").disabled = true;
    if (deleting) {
      const count = board.cards.filter(card => card.status === column.name).length;
      $("delete-summary").textContent = count
        ? `“${column.name}” contains ${count} ${count === 1 ? "card" : "cards"}. Choose where to move them before deleting this column.`
        : `Remove the empty column “${column.name}”?`;
      $("move-target").replaceChildren(new Option("Choose a column", ""),
        ...board.columns.filter(c => c.id !== column.id).map(c => new Option(c.name, c.id)));
      $("move-target").required = count > 0;
      $("move-label").hidden = $("move-target").disabled = !count;
    }
  }
  let draggedColumn = null;
  async function moveColumn(from, to, focusClass) {
    if (busy || from === to || to < 0 || to >= board.columns.length) return;
    const previous = board.columns.map(c => c.id);
    const order = previous.slice();
    order.splice(to, 0, order.splice(from, 1)[0]);
    await mutate({ action: "reorder_columns", previous, order });
    if (focusClass && $("column-dialog").open) {
      const row = $("column-list").children[to];
      const control = row?.querySelector("." + focusClass);
      if (control) (control.disabled ? row.querySelector(".column-move:enabled") : control)?.focus();
    }
  }
  function clearColumnDrag() {
    draggedColumn = null;
    for (const row of $("column-list").children) row.classList.remove("moving", "before", "after");
  }
  function renderColumns() {
    clearColumnDrag();
    $("column-list").replaceChildren(...board.columns.map((column, index) => {
      const row = node("div", null, "column-row");
      const dot = node("span", null, "column-dot");
      dot.style.backgroundColor = column.color;
      const editButton = button("Edit", "", () => {
        showColumnForm(column);
        $("column-name").focus();
      });
      const remove = button("Delete", "delete-column", () => showColumnForm(column, true));
      remove.disabled = board.columns.length === 1;
      if (remove.disabled) remove.title = "The board needs at least one column.";
      const up = button("↑", "column-move up", () => moveColumn(index, index - 1, "up"));
      const down = button("↓", "column-move down", () => moveColumn(index, index + 1, "down"));
      up.setAttribute("aria-label", "Move " + column.name + " up");
      down.setAttribute("aria-label", "Move " + column.name + " down");
      up.disabled = index === 0;
      down.disabled = index === board.columns.length - 1;
      row.draggable = board.columns.length > 1;
      row.ondragstart = event => {
        if (busy) return event.preventDefault();
        draggedColumn = index;
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", String(column.id));
        row.classList.add("moving");
      };
      row.ondragover = event => {
        if (draggedColumn === null || draggedColumn === index) return;
        event.preventDefault();
        row.classList.add(draggedColumn > index ? "before" : "after");
      };
      row.ondragleave = event => {
        if (!row.contains(event.relatedTarget)) row.classList.remove("before", "after");
      };
      row.ondrop = event => {
        if (draggedColumn === null) return;
        event.preventDefault();
        const from = draggedColumn;
        clearColumnDrag();
        moveColumn(from, index);
      };
      row.ondragend = clearColumnDrag;
      const grip = node("span", "⠿", "column-grip");
      grip.setAttribute("aria-hidden", "true");
      row.append(grip, dot, node("strong", column.name), up, down, editButton, remove);
      return row;
    }));
  }
  $("columns").onclick = () => {
    renderColumns();
    showColumnForm();
    $("column-dialog").showModal();
  };
  $("column-cancel").onclick = () => showColumnForm();
  columnForm.onsubmit = event => {
    event.preventDefault();
    const { id, version } = selectedColumn || {};
    const data = $("column-removal").hidden
      ? { action: id ? "edit_column" : "add_column", id, version,
          name: $("column-name").value, color: $("dot-color").value, description: $("column-description").value }
      : { action: "delete_column", id, version, destination: Number($("move-target").value) || null };
    mutate(data, () => showColumnForm());
  };
  const codexDialog = $("codex-dialog");
  async function codexRequest(action, fingerprint) {
    const buttons = [$("codex-connect"), $("codex-disconnect")];
    const feedback = codexDialog.querySelector(".feedback");
    feedback.textContent = "";
    buttons.forEach(b => b.disabled = true);
    try {
      const { connection } = await api({ action, fingerprint });
      $("codex-state").textContent = connection
        ? "Connected · " + connection.device + " · Expires " + new Date(connection.expires_at).toLocaleDateString()
        : "No device connected";
      $("codex-disconnect").hidden = !connection;
      $("codex-connect").textContent = connection ? "Replace connection" : "Connect Codex";
      if (action !== "assistant_status") $("codex-code").value = "";
    } catch (err) {
      feedback.textContent = err.message;
    } finally {
      buttons.forEach(b => b.disabled = false);
    }
  }
  function openCodex(code = "") {
    $("codex-code").value = code;
    $("codex-state").textContent = "Checking connection…";
    $("codex-disconnect").hidden = true;
    codexDialog.showModal();
    codexRequest("assistant_status");
  }
  $("codex").onclick = () => openCodex();
  $("codex-form").onsubmit = event => {
    event.preventDefault();
    const code = $("codex-code").value.trim();
    if (confirm("Allow device " + code.slice(0,12) + " to read and edit this board for 30 days?")) {
      codexRequest("connect_assistant", code);
    }
  };
  $("codex-disconnect").onclick = () => codexRequest("disconnect_assistant");
  function renderMembers() {
    $("codex").hidden = !board.owner;
    $("manage-roles").hidden = $("grant").hidden = $("access-note").hidden = !board.manager;
    $("members").replaceChildren(...board.members.map(m => {
      const row = node("div", null, "member");
      const username = node("span", name(m), "identity");
      if (m.email) username.append(node("small", m.email));
      if (m.labels.length) {
        const labels = node("span", null, "tags");
        for (const option of m.labels.map(labelById).filter(Boolean)) {
          labels.append(badge(option.name, option.color, option.kind === "team" ? "team-label" : ""));
        }
        username.append(labels);
      }
      const roles = node("span", null, "tags");
      for (const role of m.roleIds.map(labelById).filter(Boolean)) {
        const tag = badge(role.name, role.color, "role");
        if (role.staff_role) tag.title = staffAccess[role.staff_role] + " permissions";
        roles.append(tag);
      }
      username.append(roles);
      row.append(avatar(m), username);
      if (board.manager) {
        const actions = node("div", null, "member-actions");
        const allowed = m.staffRole !== "owner" && canManageRole(m.staffRole);
        if (allowed) actions.append(button("Edit roles", "", () => openRoles(m)));
        actions.append(button("Edit labels", "", () => editMembership(m)));
        if (allowed) actions.append(button("Remove", "", () => {
          const access = m.staffRole ? "wiki staff and board access" : "board access";
          if (confirm("Remove all roles and " + access + " for " + name(m) + "?")) {
            mutate({ action: "revoke", id: m.id, previousRoleIds: m.roleIds });
          }
        }));
        row.append(actions);
      }
      return row;
    }));
  }
  $("team").onclick = () => {
    $("people").querySelector(".feedback").textContent = "";
    renderMembers();
    $("people").showModal();
  };
  const rolePicker = $("role-picker");
  const roleError = rolePicker.querySelector(".feedback");
  let roleDraft;
  function openRoles(target, username) {
    const message = $("people").querySelector(".feedback");
    message.textContent = "";
    if (target?.staffRole === "owner" || !canManageRole(target?.staffRole)) {
      message.textContent = "You can’t change this person’s roles.";
      return;
    }
    // Keep the selection and its original membership together across background refreshes.
    const previous = target?.roleIds || [];
    const available = options("role").filter(o => o.staff_role !== "owner" && canManageRole(o.staff_role));
    const who = target ? name(target) : "@" + username;
    roleDraft = { target, username, previous, available, who };
    $("role-title").textContent = "Roles for " + who;
    choices("team-roles", "role", previous, available.filter(o => !o.staff_role));
    const staff = available.filter(o => o.staff_role);
    $("staff-roles").closest("fieldset").hidden = !staff.length;
    choices("staff-roles", "role", previous, staff);
    roleError.textContent = "";
    rolePicker.showModal();
  }
  $("grant").onsubmit = event => {
    event.preventDefault();
    const username = $("grant").elements.username.value.trim().replace(/^@/, "");
    if (!/^[A-Za-z0-9_]{3,24}$/.test(username)) {
      $("people").querySelector(".feedback").textContent = "Enter a valid username.";
      return;
    }
    openRoles(board.members.find(m => m.username.toLowerCase() === username.toLowerCase()), username);
  };
  $("role-cancel").onclick = () => rolePicker.close();
  $("role-form").onsubmit = event => {
    event.preventDefault();
    const { target, username, previous, available, who } = roleDraft;
    const roleIds = [...checked("team-roles"), ...checked("staff-roles")];
    if (!roleIds.length) {
      roleError.textContent = "Choose at least one role." + (target ? " Use Remove on the team list to revoke access." : "");
      return;
    }
    const staff = available.filter(o => o.staff_role && roleIds.includes(o.id));
    const next = staff.find(o => o.staff_role === "admin")?.staff_role || staff[0]?.staff_role || null;
    if (next !== (target?.staffRole || null)) {
      const change = next ? "Set wiki permissions to " + staffAccess[next] + " for " : "Remove wiki staff permissions from ";
      if (!confirm(change + who + "?")) return;
    }
    mutate({ action: "set_roles", id: target?.id, username, roleIds, previousRoleIds: previous }, () => {
      rolePicker.close();
      $("grant").reset();
    }, roleError);
  };
  document.querySelectorAll(".close").forEach(b => b.onclick = () => b.closest("dialog").close());
  $("create").onclick = () => edit(null);
  $("filter").onchange = $("search").oninput = render;
  for (const toggle of [$("mine"), $("flagged")]) toggle.onclick = () => {
    toggle.setAttribute("aria-pressed", String(toggle.getAttribute("aria-pressed") !== "true"));
    render();
  };
  window.addEventListener("storage", event => { if (!event.key || event.key === key) location.reload(); });
  window.addEventListener("pageshow", event => { if (event.persisted) location.reload(); });
  window.addEventListener("cf-profile-updated", refresh);
  const sync = () => { if (!document.hidden && !busy && !dragging && draggedColumn === null) refresh(); };
  function wakeBoard(event) {
    if (document.hidden) return;
    const resume = idle() || event.type === "visibilitychange";
    lastActivity = Date.now();
    if (resume) setTimeout(() => { sync(); pollCalls(); }, 1000);
  }
  for (const event of ["visibilitychange","pointerdown","keydown","wheel","touchstart"])
    document.addEventListener(event, wakeBoard, {passive:true});
  setInterval(() => { if (!idle()) sync(); }, 30000);
  refresh();
})();
