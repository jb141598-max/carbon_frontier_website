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

const columnActions = new Set(["add_column", "edit_column", "delete_column", "reorder_columns"]);

async function deleteColumn(client, body, rows) {
  const source = rows.find(c => c.id === body.id);
  if (!source || source.version !== body.version) return error("This column has changed. Reopen Columns.", 409);
  if (rows.length === 1) return error("Keep at least one column on the board.");
  const target = rows.find(c => c.id === body.destination && c.id !== source.id);
  if (target) {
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

async function changeLayout(client, body) {
  await client.query("BEGIN");
  let committed = false;
  try {
    // Lock in ID order for both operations, then read the latest display order.
    const { rows } = await client.query(
      `SELECT * FROM (
         SELECT id,name,version,sort_order FROM cf_board_columns ORDER BY id FOR UPDATE
       ) AS locked ORDER BY sort_order NULLS LAST,id`
    );
    const response = body.action === "reorder_columns"
      ? await reorderColumns(client, body, rows)
      : await deleteColumn(client, body, rows);
    if (response.ok) {
      await client.query("COMMIT");
      committed = true;
    }
    return response;
  } finally {
    if (!committed) await client.query("ROLLBACK");
  }
}

async function manageColumn(client, body) {
  if (body.action === "reorder_columns") return changeLayout(client, body);
  if (body.action !== "add_column" && (!Number.isSafeInteger(body.id) || !Number.isSafeInteger(body.version))) {
    return error("Choose a current column.");
  }
  if (body.action === "delete_column") return changeLayout(client, body);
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
        typeof status !== "string" || !status || status.length > 40 ||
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

const validId = id => Number.isInteger(id) && id > 0 && id <= 2147483647;

async function cardReplies(client, body, actor, manager) {
  if (!validId(body.cardId)) return error("Choose a card.");
  if (body.action === "list_replies") {
    if (body.before != null && !validId(body.before)) return error("Invalid reply cursor.");
    const { rows } = await client.query(
      `SELECT r.id,r.author,p.username,r.kind,r.message,r.created_at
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
  const result = await client.query(
    `INSERT INTO cf_card_replies(card_id,author,kind,message)
     SELECT id,$2,$3,$4 FROM cf_cards WHERE id=$1 RETURNING id`,
    [body.cardId, actor, body.kind, message]
  );
  return result.rows.length ? json({ ok: true, id: result.rows[0].id }) : error("This card was removed.", 404);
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
  if (["list_replies", "reply", "remove_reply"].includes(body?.action)) {
    return cardReplies(client, body, profile.id, manager);
  }
  if (body?.action === "grant" || body?.action === "revoke") {
    return manager ? manage(client, state, body) : error("Only owners and admins can manage access.", 403);
  }
  if (columnActions.has(body?.action)) {
    return manager ? manageColumn(client, body) : error("Only owners and admins can manage columns.", 403);
  }
  const members = await team(client, state, manager);
  if (body) return mutateCard(client, body, members, profile.id);
  // Read the columns and their cards from a single consistent snapshot.
  const { rows } = await client.query(
    `SELECT c.id,c.name,c.color,c.description,c.version,
       COALESCE(json_agg(k ORDER BY k.updated_at DESC,k.id DESC) FILTER (WHERE k.id IS NOT NULL),'[]') AS cards
     FROM cf_board_columns c LEFT JOIN (
       SELECT card.*,summary.reply_count,summary.last_reply,summary.verdict
       FROM cf_cards card LEFT JOIN (
         SELECT card_id,count(*)::int AS reply_count,max(id) AS last_reply,
           (array_agg(kind ORDER BY id DESC) FILTER (WHERE kind <> 'comment'))[1] AS verdict
         FROM cf_card_replies GROUP BY card_id
       ) summary ON summary.card_id=card.id
     ) k ON k.status=c.name
     GROUP BY c.id ORDER BY c.sort_order NULLS LAST,c.id`
  );
  const columns = rows.map(({ cards, ...column }) => column);
  return json({ me: profile.id, manager, members, columns, cards: rows.flatMap(row => row.cards) });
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
    if (["cf_board_columns_name_key","cf_column_name"].includes(err.constraint)) {
      return error("That column name is already in use.", 409);
    }
    if (err.constraint === "cf_card_column") return error("That column changed. Refresh the board and try again.", 409);
    if (err.constraint === "cf_username") return error(nameTaken, 409);
    console.error("Team board request failed", err.code);
    return error("Unable to reach the team workspace. Please try again.", 503);
  }
}
