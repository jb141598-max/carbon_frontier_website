(() => {
  const key = "carbon-frontier-google-session-v1";
  const menu = document.querySelector("#cf-site-menu, #wiki-site-menu");
  const toggle = document.querySelector("#cf-site-menu-toggle, #wiki-menu-toggle");
  if (!menu || !toggle) return;
  const session = () => {
    try { return JSON.parse(localStorage.getItem(key))?.idToken; } catch { return null; }
  };
  const link = document.createElement("a");
  link.className = "cf-board-link";
  link.href = "/board";
  link.innerHTML = '<svg viewBox="0 0 18 18" width="17" height="17" fill="currentColor" aria-hidden="true"><rect x="1" y="2" width="4" height="14" rx="1"/><rect x="7" y="2" width="4" height="8" rx="1"/><rect x="13" y="2" width="4" height="11" rx="1"/></svg>Board';
  if (location.pathname.startsWith("/board")) link.setAttribute("aria-current","page");
  const profile = document.createElement("div");
  profile.className = "cf-profile";
  profile.innerHTML = `<strong></strong>
    <button type="button" class="change-name">Change username</button>
    <form><label>Username
      <input name="username" placeholder="Username" autocomplete="username" minlength="3" maxlength="24" pattern="[A-Za-z0-9_]{3,24}" required title="3 to 24 letters, numbers or underscores">
    </label>
    <small>Use 3–24 letters, numbers or underscores.</small>
    <div class="name-actions"><button type="submit">Save username</button><button type="button">Cancel</button></div></form>
    <label><input type="checkbox"> Hide email</label>
    <small>Hide your address from site tools, including staff views.</small>
    <span role="status"></span>`;
  const form = profile.querySelector("form");
  const input = form.elements.username;
  const change = profile.querySelector(".change-name");
  const cancel = form.querySelector('[type="button"]');
  const checkbox = profile.querySelector('[type="checkbox"]');
  const feedback = profile.querySelector('[role="status"]');
  let token;
  let username = "";
  function editName(editing) {
    form.hidden = !editing;
    change.hidden = editing;
    cancel.hidden = !username;
    input.value = username;
    feedback.textContent = "";
  }
  change.addEventListener("click", () => {
    editName(true);
    input.select();
  });
  cancel.addEventListener("click", () => {
    editName(false);
    change.focus();
  });
  async function api(body, current) {
    const res = await fetch("/api/team-board?profile=1", {
      method: body ? "POST" : "GET", cache: "no-store",
      headers: { authorization: "Bearer " + current, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Could not load your account.");
    return data;
  }
  function display(data, keepDraft = false) {
    if (data.canBoard) toggle.before(link);
    else link.remove();
    profile.querySelector("strong").textContent = data.username ? "@" + data.username : "";
    if (!keepDraft || username !== data.username) {
      username = data.username;
      editName(!username);
    }
    checkbox.checked = data.hideEmail;
    if (!profile.isConnected) menu.prepend(profile);
  }
  async function refresh() {
    const current = session();
    if (current === token) return;
    token = current;
    profile.remove();
    link.remove();
    feedback.textContent = "";
    form.reset();
    if (!current) return;
    try {
      const data = await api(undefined, current);
      if (current === session()) display(data);
    } catch { token = null; }
  }
  async function save(nextName) {
    const current = token;
    const controls = profile.querySelectorAll("button,input");
    controls.forEach(el => el.disabled = true);
    feedback.textContent = "Saving…";
    try {
      const body = nextName && username
        ? { action: "rename", previous: username, username: nextName }
        : { username: nextName, hideEmail: checkbox.checked };
      const data = await api(body, current);
      if (current !== session()) return;
      display(data, !nextName);
      feedback.textContent = "Saved";
      window.dispatchEvent(new Event("cf-profile-updated"));
    } catch (err) {
      if (current !== session()) return;
      if (!nextName) checkbox.checked = !checkbox.checked;
      feedback.textContent = err.message;
    } finally { controls.forEach(el => el.disabled = false); }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    save(input.value);
  });
  checkbox.addEventListener("change", () => save());
  toggle.addEventListener("click", refresh);
  window.addEventListener("storage", refresh);
  window.addEventListener("cf-session", refresh);
  window.addEventListener("pageshow", event => {
    if (event.persisted) token = null;
    refresh();
  });
  refresh();
})();
