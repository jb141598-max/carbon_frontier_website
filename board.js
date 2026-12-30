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
      const oldCard = editing && board?.cards.find(c => c.id === editing.id);
      const columnsChanged = JSON.stringify(next.columns) !== JSON.stringify(board?.columns);
      const changed = JSON.stringify(next) !== JSON.stringify(board);
      board = next;
      $("notice").textContent = "";
      main.hidden = false;
      if (changed) {
        render();
        if ($("editor").open && editing) {
          const card = next.cards.find(c => c.id === editing.id);
          if (!card) {
            $("editor").close();
            $("notice").textContent = "This card was removed.";
          } else if (card.last_reply !== oldCard?.last_reply || card.reply_count !== oldCard?.reply_count) {
            loadReplies(card);
          }
        }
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
      const target = feedback.closest("dialog")?.open ? feedback : $("notice");
      target.textContent = err.message;
    } finally {
      buttons.forEach(b => b.disabled = false);
      busy = false;
    }
  }

  function resultBadge(kind) {
    const labels = { fixed: "✓ Verified fixed", broken: "Still broken", passed: "✓ Works as expected" };
    return node("span", labels[kind], "test-result " + kind);
  }

  function makeCard(card) {
    const el = button("", "card", () => edit(card));
    const meta = node("span", null, "meta");
    meta.append(node("span", card.category, "tag " + card.category), node("span", "#" + card.id));
    if (card.reply_count) {
      meta.append(node("span", card.reply_count + (card.reply_count === 1 ? " reply" : " replies"), "reply-total"));
    }
    el.append(meta, node("strong", card.title));
    if (card.description) el.append(node("span", card.description, "preview"));
    if (card.verdict) el.append(resultBadge(card.verdict));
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
      (!filter || c.category === filter) && (!mine || c.assignee === board.me) &&
      [c.title, c.description, "#" + c.id, member(c.assignee)?.username].join(" ").toLowerCase().includes(term)
    );
    $("summary").textContent = cards.length + " of " + board.cards.length + " cards";
    $("team").textContent = "Team (" + board.members.length + ")";
    $("columns").hidden = !board.manager;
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
    updateScrollControls();
  }
  for (const category of ["Task","Bug","Feature","Idea"]) {
    $("filter").add(new Option(category));
    fields.category.add(new Option(category));
  }
  const replyForm = $("reply-form");
  let threadRequest = 0;
  function makeReply(card, reply) {
    const item = node("article", null, "reply");
    const header = node("div", null, "bar");
    const author = reply.username ? "@" + reply.username : "Former member";
    const date = new Date(reply.created_at);
    const time = node("time", date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }));
    time.dateTime = date.toISOString();
    header.append(node("strong", author), time);
    if (board.manager || reply.author === board.me) {
      header.append(button("Delete", "remove-reply", () => {
        if (confirm("Delete this reply?")) {
          $("reply-feedback").classList.remove("posted");
          mutate({ action: "remove_reply", cardId: card.id, replyId: reply.id }, null, $("reply-feedback"));
        }
      }));
    }
    item.append(header);
    if (reply.kind !== "comment") item.append(resultBadge(reply.kind));
    if (reply.message) item.append(node("p", reply.message));
    return item;
  }
  async function loadReplies(card, before) {
    const request = ++threadRequest;
    const list = $("replies");
    const older = $("older");
    $("reply-count").textContent = card.reply_count || 0;
    older.hidden = true;
    if (!before) {
      $("thread").scrollTop = 0;
      list.replaceChildren(node("small", card.reply_count ? "Loading replies…" : "No replies yet."));
      if (!card.reply_count) return;
    }
    try {
      const { replies, more } = await api({ action: "list_replies", cardId: card.id, before });
      if (request !== threadRequest || !$("editor").open) return;
      if (!before) list.replaceChildren();
      list.append(...replies.map(reply => makeReply(card, reply)));
      older.hidden = !more;
      older.textContent = "Show older replies";
      older.onclick = () => loadReplies(card, replies.at(-1)?.id);
    } catch (err) {
      if (request !== threadRequest || !$("editor").open) return;
      if (!before) list.replaceChildren();
      older.hidden = false;
      older.textContent = "Retry loading replies";
      older.onclick = () => loadReplies(card, before);
    }
  }
  replyForm.onsubmit = async event => {
    event.preventDefault();
    if (!editing || busy) return;
    const message = $("reply-text").value.trim();
    const kind = $("reply-kind").value;
    $("reply-feedback").classList.remove("posted");
    if (!message && kind === "comment") {
      $("reply-feedback").textContent = "Write a reply or choose a test result.";
      $("reply-text").focus();
      return;
    }
    $("reply-text").disabled = $("reply-kind").disabled = true;
    try {
      await mutate({ action: "reply", cardId: editing.id, kind, message }, () => {
        replyForm.reset();
        $("reply-feedback").classList.add("posted");
        $("reply-feedback").textContent = "Reply posted.";
      }, $("reply-feedback"));
    } finally {
      $("reply-text").disabled = $("reply-kind").disabled = false;
    }
  };
  $("editor").addEventListener("close", () => {
    ++threadRequest;
    $("replies").replaceChildren();
    editing = null;
  });
  function edit(card, status = board.columns[0].name) {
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
    fields.status.required = true;
    fields.status.value = card?.status || status;
    fields.assignee.value = card ? member(card.assignee)?.id || "" :
      $("mine").getAttribute("aria-pressed") === "true" ? board.me : "";
    $("discussion").hidden = !card;
    $("editor").classList.toggle("has-thread", !!card);
    replyForm.reset();
    $("reply-feedback").textContent = "";
    $("editor").showModal();
    if (card) loadReplies(card);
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
  const sync = () => { if (!document.hidden && !busy && !dragging && draggedColumn === null) refresh(); };
  document.addEventListener("visibilitychange", sync);
  setInterval(sync, 30000);
  refresh();
})();
