// The permissions page and the wiki's embedded access panel use the same staff keys.
window.renderWikiRoles = function (access, elements, labels) {
  const { staffRoles, viewer } = access;
  const select = elements.memberRoleSelect;
  const selected = select.value;
  const keys = ["wiki_editor", "admin"].filter(key =>
    (key !== "admin" || viewer.canManageAdmins) && (!staffRoles || staffRoles[key]));
  const choices = keys.map(key => {
    const name = staffRoles?.[key]?.name || labels[key];
    return new Option(name === labels[key] ? name : name + " (" + labels[key] + ")", key);
  });
  if (!keys.includes("wiki_editor")) {
    choices.unshift(new Option(keys.length ? "Choose a role" : "No roles available", ""));
  }
  select.replaceChildren(...choices);
  if (keys.includes(selected)) select.value = selected;
  select.required = true;
  select.disabled = !keys.length;
  elements.saveMemberButton.disabled = !keys.length;
  for (const badge of document.querySelectorAll(".role-badge[data-role]")) {
    const key = badge.dataset.role;
    badge.style.color = staffRoles?.[key]?.color || "";
    badge.title = labels[key] || "";
  }
};
