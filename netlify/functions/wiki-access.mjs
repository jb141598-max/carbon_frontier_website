import { changeStaffRole } from "./_shared/staff-roles.mjs";
import { resolveIdentity } from "./_shared/profiles.mjs";
import { privateIdentities } from "./_shared/private-identities.mjs";
import { getDatabase } from "@netlify/database";
import {
  createAccessPayload,
  ensureConfiguredOwners,
  findRole,
  insertAuditEntry,
  json,
  loadAccessState,
  verifyGoogleRequest,
  verifyMutationOrigin,
} from "./_shared/wiki-security.mjs";

const db = getDatabase();

export const config = {
  path: "/api/wiki-access",
};

async function loadPayload(account, includeManagementData = false) {
  const client = await db.pool.connect();
  try {
    const state = await loadAccessState(client, {
      includeAudit: includeManagementData,
    });
    const payload = createAccessPayload(state, account, { includeManagementData });
    if (payload.viewer.isAssignedStaff) {
      const { rows } = await client.query("SELECT staff_role,name,color FROM cf_board_options WHERE staff_role IS NOT NULL");
      payload.staffRoles = Object.fromEntries(rows.map(({ staff_role, name, color }) => [staff_role, { name, color }]));
    }
    return payload;
  } finally {
    client.release();
  }
}

async function mutateAccess(account, body) {
  const client = await db.pool.connect();
  let committed = false;
  try {
    await client.query("BEGIN");
    await ensureConfiguredOwners(client);
    await client.query("SELECT id FROM wiki_settings WHERE id = 1 FOR UPDATE");
    const state = await loadAccessState(client);
    const actorRole = findRole(state, account.email);

    if (actorRole !== "owner" && actorRole !== "admin") {
      return { status: 403, error: "This account cannot manage wiki access." };
    }

    if (body?.action === "update_settings") {
      const visibility = body?.visibility === "public" ? "public" : "private";
      const requestedEditingMode = body?.editingMode === "open" ? "open" : "restricted";
      const editingMode = visibility === "private" ? "restricted" : requestedEditingMode;
      const reviewMode = body?.reviewMode === undefined
        ? state.reviewMode
        : body.reviewMode === "approval"
          ? "approval"
          : "immediate";

      await client.query(
        `UPDATE wiki_settings
         SET visibility = $1,
             editing_mode = $2,
             review_mode = $3,
             updated_at = NOW(),
             updated_by_email = $4
         WHERE id = 1`,
        [visibility, editingMode, reviewMode, account.email]
      );
      await insertAuditEntry(client, {
        action: "settings_updated",
        actorEmail: account.email,
        details: { visibility, editingMode, reviewMode },
      });
      await client.query("COMMIT");
      committed = true;
      return { status: 200 };
    }

    if (body?.action === "upsert_member" || body?.action === "remove_member") {
      const targetEmail = await resolveIdentity(client, body.email);
      const nextRole = body.action === "remove_member" ? null : String(body.role || "").trim().toLowerCase();
      const result = await changeStaffRole(client, state, account.email, targetEmail, nextRole);
      if (result.error) return result;
      await client.query("COMMIT");
      committed = true;
      return result;
    }

    return { status: 400, error: "Unknown wiki access action." };
  } catch (error) {
    throw error;
  } finally {
    if (!committed) {
      await client.query("ROLLBACK").catch(() => {});
    }
    client.release();
  }
}

async function handler(request) {
  try {
    if (request.method === "GET") {
      const auth = await verifyGoogleRequest(request, { optional: true });
      if (!auth.ok) {
        return json({ error: auth.message }, auth.status);
      }

      const wantsMembers = new URL(request.url).searchParams.get("includeMembers") === "1";
      const basePayload = await loadPayload(auth.account, false);
      const includeManagementData = wantsMembers && basePayload.viewer.canManageEditors;
      return json(
        includeManagementData
          ? await loadPayload(auth.account, true)
          : basePayload
      );
    }

    if (request.method !== "POST") {
      return json({ error: "Method not allowed." }, 405);
    }
    if (!verifyMutationOrigin(request)) {
      return json({ error: "Cross-site wiki access request blocked." }, 403);
    }

    const auth = await verifyGoogleRequest(request);
    if (!auth.ok) {
      return json({ error: auth.message }, auth.status);
    }

    let body;
    try {
      body = await request.json();
    } catch (error) {
      return json({ error: "Request body must be valid JSON." }, 400);
    }

    const result = await mutateAccess(auth.account, body);
    if (result.error) {
      return json({ error: result.error }, result.status);
    }
    return json(await loadPayload(auth.account, true));
  } catch (error) {
    console.error("wiki-access failed", error);
    return json({ error: "The wiki database could not complete this request." }, 500);
  }
}

export default privateIdentities(handler);
