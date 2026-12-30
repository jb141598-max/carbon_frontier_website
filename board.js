(() => {
  "use strict";
  const $ = id => document.getElementById(id);
  const key = "carbon-frontier-google-session-v1";
  const phases = ["Backlog","In progress","In review","Done"];
  const colors = ["#aca9bc","#5cafff","#ffba57","#61d796"];
  const form = $("card-form");
  const fields = form.elements;
  const main = document.querySelector("main");
  let board, editing, dragging, busy = false, sequence = 0;
  let token;
  try { token = JSON.parse(localStorage.getItem(key))?.idToken; } catch {}
  if (!token) { location.replace("/login?return=/board"); return; }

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
    if (response.status === 401) location.replace("/login?return=/board");
    if ([401,403].includes(response.status)) {
      main.hidden = true;
      board = null;
      $("lanes").replaceChildren();
      $("members").replaceChildren();
      document.querySelectorAll("dialog[open]").forEach(d => d.close());
      document.querySelector(".cf-board-link")?.remove();
    }
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "Unable to reach the board.");
    return result;
  }
  async function refresh() {
    const current = ++sequence;
    try {
      const next = await api();
      if (current !== sequence) return;
      const changed = JSON.stringify(next) !== JSON.stringify(board);
      board = next;
      $("notice").textContent = "";
      main.hidden = false;
      if (changed) {
        render();
        if ($("people").open) renderMembers();
      }
    } catch (err) {
      if (current === sequence) $("notice").textContent = err.message;
    }
  }
  async function mutate(data, done) {
    if (busy) return;
    busy = true;
    ++sequence;
    const feedback = document.querySelector("dialog[open] .feedback") || $("notice");
    feedback.textContent = "";
    const buttons = Array.from(document.querySelectorAll("dialog[open] button"));
    buttons.forEach(b => b.disabled = true);
    try {
      await api(data);
      done?.();
      await refresh();
    } catch (err) {
      const target = feedback.closest("dialog")?.open ? feedback : $("notice");
      target.textContent = err.message;
    } finally {
      buttons.forEach(b => b.disabled = false);
      busy = false;
    }
  }

  function makeCard(card) {
    const el = button("", "card", () => edit(card));
    const meta = node("span", null, "meta");
    meta.append(node("span", card.category, "tag " + card.category), node("span", "#" + card.id));
    el.append(meta, node("strong", card.title));
    if (card.description) el.append(node("span", card.description, "preview"));
    const footer = node("span", null, "meta");
    const assigned = member(card.assignee);
    const who = node("span", null, "who");
    if (assigned) who.append(avatar(assigned));
    who.append(node("b", assigned ? name(assigned) : "Unassigned"));
    footer.append(node("span", card.priority + " priority", card.priority), who);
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
    return el;
  }
  function render() {
    if (!board) return;
    const term = $("search").value.trim().toLowerCase();
    const filter = $("filter").value;
    const mine = $("mine").getAttribute("aria-pressed") === "true";
    const cards = board.cards.filter(c =>
      (!filter || c.category === filter) && (!mine || c.assignee === board.me) &&
      [c.title, c.description, "#" + c.id, member(c.assignee)?.username].join(" ").toLowerCase().includes(term)
    );
    $("summary").textContent = cards.length + " of " + board.cards.length + " cards";
    $("team").textContent = "Team (" + board.members.length + ")";
    $("lanes").replaceChildren(...phases.map((status, i) => {
      const lane = node("section", null, "lane");
      lane.style.setProperty("--dot", colors[i]);
      const list = cards.filter(c => c.status === status);
      const head = node("div", null, "lane-head");
      const add = button("+", "add", () => edit(null, status));
      add.setAttribute("aria-label", "New card in " + status);
      head.append(node("h2", status), node("span", list.length, "count"), add);
      lane.append(head, ...list.map(makeCard));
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
  }
  for (const category of ["Task","Bug","Feature","Idea"]) {
    $("filter").add(new Option(category));
    fields.category.add(new Option(category));
  }
  for (const status of phases) fields.status.add(new Option(status));
  function edit(card, status = phases[0]) {
    if (busy) return;
    editing = card;
    const creator = card && member(card.creator);
    $("card-title").textContent = card ? "Card #" + card.id : "New card";
    $("byline").textContent = card ? (creator ? "Created by " + name(creator) + " · " : "") +
      "Updated " + new Date(card.updated_at).toLocaleString() : "";
    form.querySelector(".feedback").textContent = "";
    $("remove").hidden = !card;
    fields.assignee.replaceChildren(new Option("Unassigned",""), ...board.members.map(m => new Option(name(m),m.id)));
    fields.title.value = card?.title || "";
    fields.description.value = card?.description || "";
    fields.category.value = card?.category || $("filter").value || "Task";
    fields.priority.value = card?.priority || "Normal";
    fields.status.value = card?.status || status;
    fields.assignee.value = card ? member(card.assignee)?.id || "" :
      $("mine").getAttribute("aria-pressed") === "true" ? board.me : "";
    $("editor").showModal();
  }
  form.onsubmit = event => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(form));
    mutate({ ...data, action: editing ? "update" : "create", id: editing?.id, version: editing?.version }, () => {
      $("editor").close();
      $("search").value = "";
      if ($("filter").value !== data.category) $("filter").value = "";
      if (data.assignee !== board.me) $("mine").setAttribute("aria-pressed","false");
    });
  };
  $("remove").onclick = () => {
    if (editing && confirm("Delete card #" + editing.id + " permanently?")) {
      mutate({ action: "delete", id: editing.id, version: editing.version }, () => $("editor").close());
    }
  };
  function renderMembers() {
    $("grant").hidden = $("access-note").hidden = !board.manager;
    $("members").replaceChildren(...board.members.map(m => {
      const row = node("div", null, "member");
      const username = node("span", name(m));
      if (m.email) username.append(node("small", m.email));
      row.append(avatar(m), username, node("span", m.role.replace("_"," "), "role"));
      if (m.grant) row.append(button("Remove", "", () => {
        if (confirm("Remove the board role for " + name(m) + "?")) mutate({ action: "revoke", id: m.id });
      }));
      return row;
    }));
  }
  $("team").onclick = () => {
    $("people").querySelector(".feedback").textContent = "";
    renderMembers();
    $("people").showModal();
  };
  $("grant").onsubmit = event => {
    event.preventDefault();
    mutate({ action: "grant", ...Object.fromEntries(new FormData($("grant"))) }, () => $("grant").reset());
  };
  document.querySelectorAll(".close").forEach(b => b.onclick = () => b.closest("dialog").close());
  $("create").onclick = () => edit(null);
  $("filter").onchange = $("search").oninput = render;
  $("mine").onclick = () => {
    $("mine").setAttribute("aria-pressed", String($("mine").getAttribute("aria-pressed") !== "true"));
    render();
  };
  window.addEventListener("storage", event => { if (!event.key || event.key === key) location.reload(); });
  window.addEventListener("pageshow", event => { if (event.persisted) location.reload(); });
  window.addEventListener("cf-profile-updated", refresh);
  const sync = () => { if (!document.hidden && !busy && !dragging) refresh(); };
  document.addEventListener("visibilitychange", sync);
  setInterval(sync, 30000);
  refresh();
})();
