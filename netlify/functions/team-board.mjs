import { getDatabase } from "@netlify/database";
import { createViewer, findRole, json, loadAccessState, verifyGoogleRequest, verifyMutationOrigin } from "./_shared/wiki-security.mjs";
import { usernameOf, usernameError, nameTaken, displayName } from "./_shared/profiles.mjs";

export const config = { path: "/api/team-board" };
let db;
const error = (message, status = 400) => json({ error: message }, status);
const roles = ["developer", "tester", "contributor"];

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

async function team(client, state, manager) {
  const result = await client.query(
    `SELECT * FROM cf_profiles WHERE board_role IS NOT NULL OR email=ANY($1::text[])
     ORDER BY lower(username),id`, [state.members.map(member => member.email)]
  );
  return result.rows.map(row => ({
    id: row.id, username: displayName(row),
    role: findRole(state, row.email) || row.board_role,
    ...(manager && !row.hide_email ? { email: row.email } : {}),
    ...(manager && row.board_role ? { grant: row.board_role } : {}),
  }));
}

async function manage(client, state, body) {
  if (body.action === "revoke") {
    const result = await client.query(
      "UPDATE cf_profiles SET board_role=NULL WHERE id::text=$1 AND board_role IS NOT NULL RETURNING id",
      [String(body.id)]
    );
    if (!result.rows.length) return error("That membership no longer exists.", 404);
  } else {
    const username = usernameOf(String(body.username || "").replace(/^@/, ""));
    if (!username || !roles.includes(body.role)) return error("Choose a username and a team role.");
    const result = await client.query("SELECT email FROM cf_profiles WHERE lower(username)=lower($1)", [username]);
    const email = result.rows[0]?.email;
    if (!email) return error("No account found. Ask them to set their username in Menu.", 404);
    if (findRole(state, email)) return error("That person already has access through their wiki role.");
    await client.query("UPDATE cf_profiles SET board_role=$1 WHERE email=$2", [body.role, email]);
  }
  return json({ ok: true });
}

async function mutateCard(client, body, members, actor) {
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
        !["Bug","Task","Feature","Idea"].includes(category) ||
        !["Backlog","In progress","In review","Done"].includes(status) ||
        !["Low","Normal","High","Urgent"].includes(priority)) return error("Check the card fields.");
    if (assignee && !members.some(member => member.id === assignee)) return error("Choose a current team member.");
    const fields = [title, description, category, status, priority, assignee || null];
    result = action === "create"
      ? await client.query(
        `INSERT INTO cf_cards(title,description,category,status,priority,assignee,creator)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`, [...fields, actor])
      : await client.query(
        `UPDATE cf_cards SET title=$1,description=$2,category=$3,status=$4,priority=$5,
           assignee=$6,updated_at=NOW(),version=version+1 WHERE id=$7 AND version=$8 RETURNING id`,
        [...fields, id, version]);
  }
  return result.rows.length ? json({ ok: true, id: result.rows[0].id })
    : error("Someone changed or removed this card. Reopen it to see the latest version.", 409);
}

export async function boardRequest(client, account, profileOnly, body) {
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
  const manager = viewer.canManageEditors;
  if (body?.action === "grant" || body?.action === "revoke") {
    return manager ? manage(client, state, body) : error("Only owners and admins can manage access.", 403);
  }
  const members = await team(client, state, manager);
  if (body) return mutateCard(client, body, members, profile.id);
  const cards = await client.query(
    `SELECT id,title,description,category,status,priority,assignee,creator,version,updated_at
     FROM cf_cards ORDER BY updated_at DESC,id DESC`
  );
  return json({ me: profile.id, manager, members, cards: cards.rows });
}

export default async function handler(request) {
  if (!["GET","POST"].includes(request.method)) return error("Method not allowed.", 405);
  const write = request.method === "POST";
  if (write && !verifyMutationOrigin(request)) return error("Invalid request origin.", 403);
  const auth = await verifyGoogleRequest(request);
  if (!auth.ok) return error(auth.message, auth.status);
  const body = write && await request.json().catch(() => null);
  if (write && (!body || typeof body !== "object" || Array.isArray(body))) return error("Invalid request.");
  const profileOnly = new URL(request.url).searchParams.has("profile");
  try {
    db ||= getDatabase();
    const client = await db.pool.connect();
    try {
      return await boardRequest(client, auth.account, profileOnly, body);
    } finally {
      client.release();
    }
  } catch (err) {
    if (err.constraint === "cf_username") return error(nameTaken, 409);
    console.error("Team board request failed", err.code);
    return error("Unable to reach the team workspace. Please try again.", 503);
  }
}
