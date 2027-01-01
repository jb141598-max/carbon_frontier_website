import { linkSupport } from "./_shared/support.mjs";
import { readAudit } from "./_shared/moderator-audit.mjs";
import { dashboardRelease } from "./_shared/releases.mjs";
import { authorizeAssistant, discordSource, pairing, pairingActions } from "./_shared/board-assistant.mjs";
import { changeStaffRole } from "./_shared/staff-roles.mjs";
import { getDatabase } from "@netlify/database";
import { createViewer, findRole, json, loadAccessState, verifyGoogleRequest, verifyMutationOrigin } from "./_shared/wiki-security.mjs";
import { usernameOf, usernameError, nameTaken, displayName } from "./_shared/profiles.mjs";

import { notificationActions, notificationRequest, cardSnapshot, cardEvents, recordEvents, deliverPush } from "./_shared/board-notifications.mjs";

export const config = { path: "/api/team-board" };
let db;
const error = (message, status = 400) => json({ error: message }, status);

async function saveProfile(client, email, body) {
  const username = usernameOf(body.username);
  if (body.username != null && !username) return error(usernameError);
  if (body.action === "rename") {
    const previous = usernameOf(body.previous);
    if (!username || !previous) return error(usernameError);
    // Match the signed-in account and the name this tab actually displayed.
    const result = await client.query(
      "UPDATE cf_profiles SET username=$1 WHERE email=$2 AND username=$3 RETURNING *",
      [username, email, previous]
    );
    return result.rows[0] || error("Your username changed elsewhere. Refresh and try again.", 409);
  }
  if (typeof body.hideEmail !== "boolean") return error("Choose an email visibility setting.");
  const result = await client.query(
    `INSERT INTO cf_profiles(email,username,hide_email) VALUES ($1,$2,$3)
     ON CONFLICT(email) DO UPDATE SET
       username=COALESCE(cf_profiles.username,EXCLUDED.username), hide_email=EXCLUDED.hide_email
     WHERE cf_profiles.username IS NULL OR EXCLUDED.username IS NULL
        OR cf_profiles.username=EXCLUDED.username RETURNING *`,
    [email, username, body.hideEmail]
  );
  return result.rows[0] || error("Your username is already set. Refresh this page.", 409);
}

// Keep one regular role in board_role for the existing access and support checks.
// Additional roles use the same option foreign keys as labels, in a separate kind.
// Only wiki_members grants staff permissions, even when both staff titles are shown.
const extraRoles = `ARRAY(
  SELECT o.id FROM cf_member_labels l JOIN cf_board_options o ON o.id=l.option_id
  WHERE l.member_id=p.id AND o.kind='role' ORDER BY o.id
) AS extra_roles`;

function assignedRoles(row, staff, roles) {
  return roles.filter(o => o.kind === "role" && (
    (o.staff_role ? o.staff_role === staff : o.name === row.board_role) ||
    (row.extra_roles?.includes(o.id) && (!o.staff_role || (staff === "admin" && o.staff_role === "wiki_editor")))
  )).map(o => o.id);
}

async function team(client, state, manager, roles = []) {
  const result = await client.query(
    `SELECT p.*, ${extraRoles},
       ARRAY(SELECT l.option_id FROM cf_member_labels l JOIN cf_board_options o ON o.id=l.option_id
             WHERE l.member_id=p.id AND o.kind IN ('team','tag') ORDER BY l.option_id) AS labels
     FROM cf_profiles p WHERE board_role IS NOT NULL OR email=ANY($1::text[])
     ORDER BY lower(username),id`, [state.members.map(member => member.email)]
  );
  return result.rows.map(row => {
    const staffRole = findRole(state, row.email);
    return {
      id: row.id, username: displayName(row), labels: row.labels, labelsVersion: row.labels_version,
      staffRole, role: staffRole || row.board_role, roleIds: assignedRoles(row, staffRole, roles),
      ...(manager && !row.hide_email ? { email: row.email } : {}),
    };
  });
}

async function changeMembership(client, state, actor, body) {
  const revoke = body.action === "revoke";
  const legacy = body.action === "grant";
  const byId = revoke || (!legacy && body.id != null);
  const username = usernameOf(String(body.username || "").trim().replace(/^@/, ""));
  if (!byId && !username) return error("Choose a username.");
  const { rows: roles } = await client.query(
    "SELECT * FROM cf_board_options WHERE kind='role' ORDER BY id FOR SHARE"
  );
  const target = (await client.query(
    `SELECT p.email,p.id,p.board_role,${extraRoles} FROM cf_profiles p
     WHERE ${byId ? "p.id::text=$1" : "lower(p.username)=lower($1)"} FOR UPDATE`,
    [byId ? String(body.id) : username]
  )).rows[0];
  if (!target) return error("No account found. Ask them to set their username in Menu.", 404);
  const previous = findRole(state, target.email);
  if (previous === "owner") return error("Owner access is protected.", 403);
  if (previous === "admin" && !actor.canManageAdmins) return error("Only owners can manage administrators.", 403);
  if (byId && !previous && !target.board_role) return error("That membership no longer exists.", 404);
  const current = assignedRoles(target, previous, roles);
  const stale = () => error("Their roles changed. Reopen the team and try again.", 409);
  let ids = revoke ? [] : body.roleIds;
  if (legacy || (revoke && body.previousRoleIds == null)) {
    // Old single-select clients must not overwrite a combination of roles.
    if (current.length > 1 || (body.previousStaff || null) !== previous) return stale();
    if (legacy) {
      const role = roles.find(o => o.name.toLowerCase() === String(body.role || "").trim().toLowerCase());
      if (!role) return error("Choose a current board role.");
      if ((role.staff_role || body.roleId != null) && role.id !== body.roleId) return stale();
      ids = [role.id];
    }
  } else {
    const before = body.previousRoleIds;
    if (!Array.isArray(before) || before.length !== current.length || !current.every(id => before.includes(id))) return stale();
    if (!byId && (previous || target.board_role)) return stale();
  }
  if (!Array.isArray(ids) || (!revoke && !ids.length) || ids.length > roles.length || !ids.every(validId)) {
    return error("Choose at least one role. Use Remove to revoke all access.");
  }
  const selected = roles.filter(o => ids.includes(o.id));
  if (selected.length !== ids.length) return error("Choose current roles without duplicates.");
  if (selected.some(o => o.staff_role === "owner")) return error("Owner access is protected.", 403);
  const nextStaff = selected.find(o => o.staff_role === "admin")?.staff_role ||
    selected.find(o => o.staff_role === "wiki_editor")?.staff_role || null;
  if (nextStaff !== previous) {
    const result = await changeStaffRole(client, state, actor.email, target.email, nextStaff);
    if (result.error) return error(result.error, result.status);
  }
  const primary = selected.find(o => !o.staff_role);
  const extras = selected.filter(o => o !== primary && !(o.staff_role && o.staff_role === nextStaff));
  await client.query("UPDATE cf_profiles SET board_role=$1 WHERE email=$2", [primary?.name || null, target.email]);
  if (target.extra_roles?.length) {
    await client.query("DELETE FROM cf_member_labels WHERE member_id=$1 AND option_id=ANY($2::int[])",
      [target.id, target.extra_roles]);
  }
  if (extras.length) {
    await client.query("INSERT INTO cf_member_labels(member_id,option_id) SELECT $1,unnest($2::int[])",
      [target.id, extras.map(o => o.id)]);
  }
  return json({ ok: true });
}

const staffDefaults = new Map([
  ["admin", ["Admin", "#ffbf69"]],
  ["wiki_editor", ["Wiki Editor", "#83e3b8"]],
]);

async function manageRoles(client, account, body) {
  return transaction(client, async () => {
    await client.query("SELECT id FROM wiki_settings WHERE id=1 FOR UPDATE");
    const state = await loadAccessState(client);
    const actor = createViewer(state, account);
    if (!actor.canManageEditors) return error("Only owners and admins can manage access.", 403);
    if (["grant", "set_roles", "revoke"].includes(body.action)) return changeMembership(client, state, actor, body);
    if (body.action === "restore_staff_role") {
      const defaults = staffDefaults.get(body.staffRole);
      if (!defaults) return error("Choose a removable staff role.");
      if (body.staffRole === "admin" && !actor.canManageAdmins) return error("Only owners can restore Admin.", 403);
      await client.query(
        "INSERT INTO cf_board_options(kind,staff_role,name,color) VALUES ('role',$1,$2,$3) ON CONFLICT (staff_role) DO NOTHING",
        [body.staffRole, ...defaults]
      );
      return json({ ok: true });
    }
    const { rows } = await client.query("SELECT * FROM cf_board_options WHERE kind='role' ORDER BY id FOR UPDATE");
    const current = rows.find(o => o.id === body.id && o.version === body.version);
    if (body.action !== "add_option" && !current) return error("This role changed. Reopen Manage roles.", 409);
    const key = body.action === "add_option" ? null : current.staff_role;
    if (key && key !== "wiki_editor" && !actor.canManageAdmins) return error("Only owners can edit this role.", 403);
    if (body.action === "delete_option") {
      if (key === "owner") return error("Owner cannot be deleted.", 403);
      if (!key && rows.filter(o => !o.staff_role).length === 1) return error("Keep at least one regular team role.");
      await client.query("DELETE FROM cf_board_options WHERE id=$1", [current.id]);
      return json({ ok: true });
    }
    return manageOption(client, body, key);
  });
}

const columnActions = new Set(["add_column", "edit_column", "delete_column", "reorder_columns"]);

async function deleteColumn(client, body, rows, alerts) {
  const source = rows.find(c => c.id === body.id);
  if (!source || source.version !== body.version) return error("This column has changed. Reopen Columns.", 409);
  if (rows.length === 1) return error("Keep at least one column on the board.");
  const target = rows.find(c => c.id === body.destination && c.id !== source.id);
  if (target) {
    const cards = (await client.query(cardSnapshot + " WHERE c.status=$1 FOR UPDATE", [source.name])).rows;
    if (cards.length) {
      const members = await team(client, alerts.state, false);
      await recordEvents(client, cards.flatMap(c => cardEvents(members, alerts.actor, { ...c, status: target.name }, c)), alerts.pending);
    }
    await client.query(
      `UPDATE cf_cards SET status=$1,version=version+1,updated_at=NOW() WHERE status=$2`,
      [target.name, source.name]
    );
  } else if ((await client.query("SELECT 1 FROM cf_cards WHERE status=$1 LIMIT 1", [source.name])).rows.length) {
    return error("Choose another column for the cards before deleting this one.", 409);
  }
  await client.query("DELETE FROM cf_board_columns WHERE id=$1", [source.id]);
  return json({ ok: true });
}

async function reorderColumns(client, { previous, order }, rows) {
  const ids = rows.map(row => row.id);
  if (!Array.isArray(previous) || !Array.isArray(order)) return error("Choose a column order.");
  if (previous.length !== ids.length || previous.some((id, i) => id !== ids[i])) {
    return error("The column order has changed. Refresh the board and try again.", 409);
  }
  const unique = new Set(order);
  if (order.length !== ids.length || unique.size !== ids.length || !ids.every(id => unique.has(id))) {
    return error("Include each column exactly once.");
  }
  // Only update positions. An open description editor remains valid after a move.
  await client.query(
    `UPDATE cf_board_columns SET sort_order=array_position($1::int[],id) WHERE id=ANY($1::int[])`,
    [order]
  );
  return json({ ok: true });
}

async function transaction(client, work) {
  await client.query("BEGIN");
  let committed = false;
  try {
    const result = await work();
    if (result.ok) {
      await client.query("COMMIT");
      committed = true;
    }
    return result;
  } finally {
    if (!committed) await client.query("ROLLBACK");
  }
}

async function manageOption(client, { action, kind, id, version, name, color }, staffRole = null) {
  if (!["team", "tag", "category", "priority", "role"].includes(kind)) return error("Choose a label type.");
  if (action !== "add_option" && (!validId(id) || !validId(version))) return error("Choose a current label.");
  const stale = () => error("This label changed. Reopen Labels and try again.", 409);
  if (action === "delete_option") {
    return transaction(client, async () => {
      const { rows } = await client.query(
        "SELECT id,version FROM cf_board_options WHERE kind=$1 ORDER BY id FOR UPDATE", [kind]
      );
      if (!rows.some(o => o.id === id && o.version === version)) return stale();
      if (rows.length === 1 && ["category","priority"].includes(kind)) {
        return error("Keep at least one card category and one priority.");
      }
      // Foreign keys protect both member labels and assignment rules.
      await client.query("DELETE FROM cf_board_options WHERE id=$1", [id]);
      return json({ ok: true });
    });
  }
  name = typeof name === "string" && name.trim().replace(/\s+/g, " ");
  if (!name || name.length > 40 || name.includes("\0")) return error("Use a label name between 1 and 40 characters.");
  if (kind === "role") {
    const reserved = new Map([["owner","owner"],["admin","admin"],["administrator","admin"],["wikieditor","wiki_editor"]]);
    const key = reserved.get(name.toLowerCase().replace(/[\s_-]/g, ""));
    if (key && key !== staffRole) return error("That name is reserved for wiki staff.");
  }
  if (typeof color !== "string" || !/^#[a-f0-9]{6}$/i.test(color)) return error("Choose a valid color.");
  const result = action === "add_option"
    ? await client.query("INSERT INTO cf_board_options(kind,name,color) VALUES ($1,$2,$3) RETURNING id", [kind,name,color])
    : await client.query(
      `UPDATE cf_board_options SET name=$2,color=$3,version=version+1
       WHERE kind=$1 AND id=$4 AND version=$5 RETURNING id`, [kind,name,color,id,version]
    );
  return result.rows.length ? json({ ok: true, id: result.rows[0].id }) : stale();
}

function validLabels(ids, options, singleTeam = false) {
  if (!Array.isArray(ids) || ids.length > options.length || !ids.every(validId)) return false;
  const selected = options.filter(o => ids.includes(o.id));
  return selected.length === ids.length && selected.every(o => ["team","tag"].includes(o.kind)) &&
    (!singleTeam || selected.filter(o => o.kind === "team").length <= 1);
}

async function labelMember(client, body, members, options, alerts) {
  if (!members.some(m => m.id === body.id)) return error("Choose a current team member.");
  if (!validId(body.version) || !validLabels(body.labels, options)) return error("Choose current team categories and tags.");
  return transaction(client, async () => {
    const result = await client.query(
      "UPDATE cf_profiles SET labels_version=labels_version+1 WHERE id=$1 AND labels_version=$2 RETURNING id",
      [body.id, body.version]
    );
    if (!result.rows.length) return error("This member changed. Reopen their labels.", 409);
    await client.query(`DELETE FROM cf_member_labels l USING cf_board_options o
      WHERE l.member_id=$1 AND o.id=l.option_id AND o.kind IN ('team','tag')`, [body.id]);
    await client.query("INSERT INTO cf_member_labels(member_id,option_id) SELECT $1,unnest($2::int[])", [body.id, body.labels]);
    const person = members.find(m => m.id === body.id);
    if (person.id !== alerts.actor && body.labels.some(id => !person.labels.includes(id))) {
      const { rows } = await client.query(cardSnapshot + " WHERE EXISTS (SELECT 1 FROM cf_card_targets WHERE card_id=c.id)");
      const newlyAssigned = rows.filter(c => !c.targets.every(id => person.labels.includes(id)));
      const updated = { ...person, labels: body.labels };
      await recordEvents(client, newlyAssigned.flatMap(c => cardEvents([updated], alerts.actor, c)), alerts.pending);
    }
    return json({ ok: true });
  });
}

async function changeLayout(client, body, alerts) {
  return transaction(client, async () => {
    // Lock in ID order for both operations, then read the latest display order.
    const { rows } = await client.query(
      `SELECT * FROM (
         SELECT id,name,version,sort_order FROM cf_board_columns ORDER BY id FOR UPDATE
       ) AS locked ORDER BY sort_order NULLS LAST,id`
    );
    return body.action === "reorder_columns"
      ? reorderColumns(client, body, rows)
      : deleteColumn(client, body, rows, alerts);
  });
}

async function manageColumn(client, body, alerts) {
  if (body.action === "reorder_columns") return changeLayout(client, body, alerts);
  if (body.action !== "add_column" && (!Number.isSafeInteger(body.id) || !Number.isSafeInteger(body.version))) {
    return error("Choose a current column.");
  }
  if (body.action === "delete_column") return changeLayout(client, body, alerts);
  const name = typeof body.name === "string" && body.name.trim().replace(/\s+/g, " ");
  if (!name || name.length > 40) return error("Use a column name between 1 and 40 characters.");
  if (typeof body.color !== "string" || !/^#[a-f0-9]{6}$/i.test(body.color)) return error("Choose a valid dot color.");
  if (body.description !== undefined && (typeof body.description !== "string" || body.description.length > 500)) {
    return error("Use up to 500 characters for the column description.");
  }
  const description = body.description?.trim();
  const result = body.action === "add_column"
    ? await client.query("INSERT INTO cf_board_columns(name,color,description) VALUES ($1,$2,$3) RETURNING id", [name, body.color, description || ""])
    : await client.query(
      `UPDATE cf_board_columns SET name=$1,color=$2,description=COALESCE($3,description),version=version+1
       WHERE id=$4 AND version=$5 RETURNING id`,
      [name, body.color, description ?? null, body.id, body.version]
    );
  return result.rows.length ? json({ ok: true }) : error("This column has changed. Reopen Columns.", 409);
}

async function mutateCard(client, body, members, actor, options, pending) {
  const { action, id, version, category, status, priority, assignee } = body;
  if (!["create", "update", "delete"].includes(action)) return error("Unknown board action.");
  if (action !== "create" && (!Number.isSafeInteger(id) || !Number.isSafeInteger(version))) {
    return error("Choose a card to edit.");
  }
  let result;
  if (action === "delete") {
    result = await client.query("DELETE FROM cf_cards WHERE id=$1 AND version=$2 RETURNING id", [id, version]);
  } else {
    const title = typeof body.title === "string" && body.title.trim();
    const description = typeof body.description === "string" ? body.description.trim() : "";
    if (!title || title.length > 120 || description.length > 5000 ||
        !options.some(o => o.kind === "category" && o.name === category) ||
        typeof status !== "string" || !status || status.length > 40 ||
        !options.some(o => o.kind === "priority" && o.name === priority)) return error("Check the card fields.");
    if (assignee && !members.some(member => member.id === assignee)) return error("Choose a current team member.");
    const targets = body.targets === undefined ? [] : body.targets;
    if (!validLabels(targets, options, true) || (assignee && targets.length)) {
      return error("Choose an individual or one team category with optional member tags.");
    }
    const source = discordSource(body.discord_url);
    if (source === false) return error("Paste a Discord server message link.");
    if (body.flagged !== undefined && typeof body.flagged !== "boolean") return error("Choose a valid flag.");
    const fields = [title, description, category, status, priority, assignee || null];
    return transaction(client, async () => {
      const prior = action === "update"
        ? (await client.query(cardSnapshot + " WHERE c.id=$1 AND c.version=$2 FOR UPDATE", [id, version])).rows[0]
        : null;
      if (action === "update" && !prior) return cardConflict();
      const saved = action === "create"
        ? await client.query(
          `INSERT INTO cf_cards(title,description,category,status,priority,assignee,creator,flagged,discord_url,codex_created,codex_edited)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10) RETURNING id`,
          [...fields, actor, body.flagged ?? false, source, actor === null])
        : await client.query(
          `UPDATE cf_cards SET title=$1,description=$2,category=$3,status=$4,priority=$5,
             assignee=$6,updated_at=NOW(),version=version+1,flagged=COALESCE($9,flagged),
             discord_url=CASE WHEN $10 THEN $11 ELSE discord_url END,codex_edited=$12
           WHERE id=$7 AND version=$8 RETURNING id`,
          [...fields, id, version, body.flagged ?? null, body.discord_url !== undefined, source, actor === null]);
      const cardId = saved.rows[0]?.id;
      if (!cardId) return cardConflict();
      // Older clients have no group controls. Preserve group rules on unrelated edits.
      if (action === "update" && (body.targets !== undefined || assignee)) {
        await client.query("DELETE FROM cf_card_targets WHERE card_id=$1", [cardId]);
      }
      if (targets.length) await client.query(
        "INSERT INTO cf_card_targets(card_id,option_id) SELECT $1,unnest($2::int[])", [cardId, targets]
      );
      const current = { id: cardId, status, priority, assignee,
        targets: body.targets === undefined && !assignee && prior ? prior.targets : targets };
      await recordEvents(client, cardEvents(members, actor, current, prior), pending);
      return json({ ok: true, id: cardId });
    });
  }
  return result.rows.length ? json({ ok: true, id }) : cardConflict();
}

const cardConflict = () => error("Someone changed or removed this card. Reopen it to see the latest version.", 409);
const validId = id => Number.isInteger(id) && id > 0 && id <= 2147483647;

async function cardReplies(client, body, actor, manager, alerts) {
  if (!validId(body.cardId)) return error("Choose a card.");
  if (body.action === "list_replies") {
    if (body.before != null && !validId(body.before)) return error("Invalid reply cursor.");
    const { rows } = await client.query(
      `SELECT r.id,r.author,p.username,r.kind,r.message,r.created_at,r.codex_reply
       FROM cf_card_replies r LEFT JOIN cf_profiles p ON p.id=r.author
       WHERE r.card_id=$1 AND ($2::int IS NULL OR r.id<$2)
       ORDER BY r.id DESC LIMIT 31`, [body.cardId, body.before ?? null]
    );
    return json({ replies: rows.slice(0, 30), more: rows.length > 30 });
  }
  if (body.action === "remove_reply") {
    if (!validId(body.replyId)) return error("Choose a reply.");
    const result = await client.query(
      `DELETE FROM cf_card_replies WHERE card_id=$1 AND id=$2 AND (author=$3 OR $4::boolean) RETURNING id`,
      [body.cardId, body.replyId, actor, manager]
    );
    return result.rows.length ? json({ ok: true }) : error("This reply is unavailable or you cannot remove it.", 404);
  }
  const message = typeof body.message === "string" ? body.message.trim() : "";
  if (!["comment", "fixed", "broken", "passed"].includes(body.kind)) return error("Choose a reply type.");
  if (body.kind === "comment" && !message) return error("Write a comment or choose a test result.");
  if (message.length > 2000 || message.includes("\0")) return error("Use up to 2,000 characters for a reply.");
  return transaction(client, async () => {
    const card = (await client.query(cardSnapshot + " WHERE c.id=$1 FOR SHARE", [body.cardId])).rows[0];
    if (!card) return error("This card was removed.", 404);
    const result = await client.query(
      `INSERT INTO cf_card_replies(card_id,author,kind,message,codex_reply) VALUES ($1,$2,$3,$4,$2::uuid IS NULL) RETURNING id`,
      [body.cardId, actor, body.kind, message]
    );
    const members = await team(client, alerts.state, false);
    await recordEvents(client, cardEvents(members, actor, card, null, true), alerts.pending);
    return json({ ok: true, id: result.rows[0].id });
  });
}

export async function boardRequest(client, account, profileOnly, body, pending = []) {
  const state = await loadAccessState(client);
  const viewer = createViewer(state, account);
  const profile = profileOnly && body
    ? await saveProfile(client, viewer.email, body)
    : (await client.query("SELECT * FROM cf_profiles WHERE email=$1", [viewer.email])).rows[0];
  if (profile instanceof Response) return profile;
  const canBoard = viewer.isAssignedStaff || Boolean(profile?.board_role);
  if (profileOnly) return json({
    username: profile?.username || "", hideEmail: profile?.hide_email !== false, canBoard,
  });
  if (!canBoard) return error("This board is restricted to the Carbon Frontier team.", 403);
  if (!profile?.username) return error("Choose a username in Menu to start using the board.", 409);
  if (body?.action === "moderator_audit") return readAudit(client,viewer,body);
  if (body?.action === "release") return dashboardRelease(client,viewer,profile,body);
  if (["support_link", "support_unlink", "support_status", "support_menu", "support_duty", "support_test"].includes(body?.action)) {
    return linkSupport(client, profile.id, body);
  }
  if (pairingActions.has(body?.action)) return pairing(client, viewer, body);
  const manager = viewer.canManageEditors;
  const alerts = { actor: profile.id, state, pending };
  if (notificationActions.has(body?.action)) return notificationRequest(client, profile, body);
  if (["list_replies", "reply", "remove_reply"].includes(body?.action)) {
    return cardReplies(client, body, profile.id, manager, alerts);
  }
  if (["grant","set_roles","revoke","restore_staff_role"].includes(body?.action) ||
      (body?.kind === "role" && ["add_option","edit_option","delete_option"].includes(body.action))) {
    return manager ? manageRoles(client, account, body) : error("Only owners and admins can manage access.", 403);
  }
  if (columnActions.has(body?.action)) {
    return manager ? manageColumn(client, body, alerts) : error("Only owners and admins can manage columns.", 403);
  }
  if (["add_option", "edit_option", "delete_option", "label_member"].includes(body?.action)) {
    if (!manager) return error("Only owners and admins can manage labels.", 403);
    if (body.action !== "label_member") return manageOption(client, body);
  }
  const { rows: options } = await client.query("SELECT * FROM cf_board_options ORDER BY id");
  const members = await team(client, state, manager, options);
  if (body?.action === "label_member") return labelMember(client, body, members, options, alerts);
  if (body) return mutateCard(client, body, members, profile.id, options, pending);
  const { columns, cards } = await boardCards(client);
  const { unread, latest, support, linked } = (await client.query(
    `SELECT count(*)::int AS unread,max(id) AS latest,max(id) FILTER (WHERE kind='support') AS support,
       EXISTS(SELECT 1 FROM cf_support_links WHERE member_id=$1) AS linked
       FROM cf_notifications WHERE recipient=$1 AND NOT is_read`, [profile.id]
  )).rows[0];
  return json({ me: profile.id, unread, latest, support, linked, manager, owner: viewer.canManageAdmins, members, options, columns, cards });
}

async function boardCards(client) {
  // Read the columns and their cards from a single consistent snapshot.
  const { rows } = await client.query(
    `SELECT c.id,c.name,c.color,c.description,c.version,
       COALESCE(json_agg(k ORDER BY k.updated_at DESC,k.id DESC) FILTER (WHERE k.id IS NOT NULL),'[]') AS cards
     FROM cf_board_columns c LEFT JOIN (
       SELECT card.*,ARRAY(SELECT option_id FROM cf_card_targets WHERE card_id=card.id ORDER BY option_id) AS targets,
         summary.reply_count,summary.last_reply,summary.verdict
       FROM cf_cards card LEFT JOIN (
         SELECT card_id,count(*)::int AS reply_count,max(id) AS last_reply,
           (array_agg(kind ORDER BY id DESC) FILTER (WHERE kind <> 'comment'))[1] AS verdict
         FROM cf_card_replies GROUP BY card_id
       ) summary ON summary.card_id=card.id
     ) k ON k.status=c.name
     GROUP BY c.id ORDER BY c.sort_order NULLS LAST,c.id`
  );
  const columns = rows.map(({ cards, ...column }) => column);
  return { columns, cards: rows.flatMap(row => row.cards) };
}

export async function assistantRequest(client, token, profileOnly, body, pending = []) {
  const denied = await authorizeAssistant(client, token, profileOnly, body);
  if (denied) return denied;
  const state = await loadAccessState(client);
  if (body?.action === "reply" || body?.action === "list_replies") {
    return cardReplies(client, body, null, false, { state, actor: null, pending });
  }
  const members = await team(client, state, false);
  const { rows: options } = await client.query("SELECT * FROM cf_board_options WHERE kind<>'role' ORDER BY id");
  if (body) return mutateCard(client, body, members, null, options, pending);
  return json({ ...await boardCards(client), options,
    members: members.map(({ id, username, labels }) => ({ id, username, labels })) });
}

export default async function handler(request) {
  if (!["GET","POST"].includes(request.method)) return error("Method not allowed.", 405);
  const write = request.method === "POST";
  if (write && !verifyMutationOrigin(request)) return error("Invalid request origin.", 403);
  const authorization = request.headers.get("authorization") || "";
  const assistant = authorization.startsWith("Bearer cfboard_");
  const auth = assistant ? null : await verifyGoogleRequest(request);
  if (!assistant && !auth.ok) return error(auth.message, auth.status);
  const body = write && await request.json().catch(() => null);
  if (write && (!body || typeof body !== "object" || Array.isArray(body))) return error("Invalid request.");
  const profileOnly = new URL(request.url).searchParams.has("profile");
  try {
    db ||= getDatabase();
    const pending = [];
    let response;
    const client = await db.pool.connect();
    try {
      response = assistant
        ? await assistantRequest(client, authorization.slice(7), profileOnly, body, pending)
        : await boardRequest(client, auth.account, profileOnly, body, pending);
    } finally {
      client.release();
    }
    if (response.ok && pending.length) {
      await deliverPush(db.pool, pending).catch(() => console.warn("Unable to deliver board notifications"));
    }
    return response;
  } catch (err) {
    if (err.constraint === "cf_discord_source") return error("That Discord report already has a card. Search for its message link.", 409);
    if (["cf_board_columns_name_key","cf_column_name"].includes(err.constraint)) {
      return error("That column name is already in use.", 409);
    }
    if (["cf_member_role","cf_staff_membership"].includes(err.constraint) || (err.code === "23503" && body?.kind === "role")) {
      return error(body?.action === "delete_option" ? "Reassign members using this role before deleting it."
        : "That role changed. Refresh the board and try again.", 409);
    }
    if (err.constraint === "cf_card_column") return error("That column changed. Refresh the board and try again.", 409);
    if (["cf_option_name","cf_board_options_kind_name_key"].includes(err.constraint)) {
      return error("That label already exists in this list.", 409);
    }
    if (err.code === "23503" && body?.action === "delete_option") {
      return error("This label is in use. Remove it from members and cards first.", 409);
    }
    if (err.code === "23503") return error("A selection changed. Refresh the board and try again.", 409);
    if (err.constraint === "cf_username") return error(nameTaken, 409);
    console.error("Team board request failed", err.code);
    return error("Unable to reach the team workspace. Please try again.", 503);
  }
}
