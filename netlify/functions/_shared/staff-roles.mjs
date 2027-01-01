import { ASSIGNABLE_ROLES, canActorManageTarget, findRole, insertAuditEntry, isValidEmail } from "./wiki-security.mjs";

// Both callers hold the wiki_settings row lock and read fresh membership inside the transaction.
export async function changeStaffRole(client, state, actorEmail, targetEmail, nextRole) {
  const actorRole = findRole(state, actorEmail);
  const previousRole = findRole(state, targetEmail);
  if (!isValidEmail(targetEmail)) return { status: 400, error: "Enter a valid email address or @username." };
  if (previousRole === "owner" || nextRole === "owner") {
    return { status: 403, error: "Owner access is protected." };
  }
  if (!canActorManageTarget(actorRole, previousRole) || (nextRole === "admin" && actorRole !== "owner")) {
    return { status: 403, error: "Only owners can manage administrators." };
  }

  if (nextRole === null) {
    if (!previousRole) return { status: 404, error: "That assigned wiki member was not found." };
    await client.query("DELETE FROM wiki_members WHERE email=$1", [targetEmail]);
  } else {
    if (!ASSIGNABLE_ROLES.has(nextRole)) return { status: 400, error: "Choose a wiki staff role." };
    const role = await client.query("SELECT id FROM cf_board_options WHERE staff_role=$1 FOR KEY SHARE", [nextRole]);
    if (!role.rows.length) return { status: 409, error: "Restore this role in Team → Manage roles first." };
    await client.query("INSERT INTO cf_profiles(email) VALUES ($1) ON CONFLICT (email) DO NOTHING", [targetEmail]);
    await client.query(
      `INSERT INTO wiki_members (email, role, assigned_at, assigned_by_email)
       VALUES ($1, $2, NOW(), $3)
       ON CONFLICT (email) DO UPDATE SET role=EXCLUDED.role,
         assigned_at=CASE WHEN wiki_members.role=EXCLUDED.role THEN wiki_members.assigned_at ELSE NOW() END,
         assigned_by_email=EXCLUDED.assigned_by_email`,
      [targetEmail, nextRole, actorEmail]
    );
  }
  // The wiki panel can also demote or remove an admin. Retire the optional
  // secondary Editor title when it no longer accompanies Admin.
  if (previousRole === "admin" && nextRole !== "admin") {
    await client.query(`DELETE FROM cf_member_labels l USING cf_profiles p, cf_board_options o
      WHERE p.email=$1 AND l.member_id=p.id AND o.id=l.option_id AND o.staff_role='wiki_editor'`, [targetEmail]);
  }
  await insertAuditEntry(client, {
    action: !nextRole ? "member_removed" : previousRole ? "member_role_changed" : "member_added",
    actorEmail, targetEmail, details: { previousRole, nextRole },
  });
  return { status: 200 };
}
