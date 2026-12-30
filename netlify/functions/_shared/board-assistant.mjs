import { createHash } from "node:crypto";
import { json } from "./wiki-security.mjs";

export function discordSource(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || value.length > 512) return false;
  const match = value.trim().match(/^https:\/\/(?:(?:canary|ptb|www)\.)?discord(?:app)?\.com\/channels\/(\d{15,20}\/\d{15,20}\/\d{15,20})\/?(?:[?#].*)?$/i);
  return match ? "https://discord.com/channels/" + match[1] : false;
}

export const pairingActions = new Set(["assistant_status", "connect_assistant", "disconnect_assistant"]);

export async function pairing(client, viewer, body) {
  if (!viewer.canManageAdmins) return json({ error: "Only the owner can manage this connection." }, 403);
  if (body.action === "connect_assistant") {
    if (typeof body.fingerprint !== "string" || !/^[0-9a-f]{64}$/.test(body.fingerprint)) {
      return json({ error: "Use the full connection code from Codex." }, 400);
    }
    await client.query(
      `INSERT INTO cf_board_assistant(fingerprint,expires_at) VALUES ($1,now()+interval '30 days')
       ON CONFLICT (singleton) DO UPDATE SET fingerprint=EXCLUDED.fingerprint,expires_at=EXCLUDED.expires_at`,
      [body.fingerprint]
    );
  } else if (body.action === "disconnect_assistant") {
    await client.query("DELETE FROM cf_board_assistant WHERE singleton");
  }
  const { rows } = await client.query(
    "SELECT left(fingerprint,12) AS device,expires_at FROM cf_board_assistant WHERE expires_at>now()"
  );
  return json({ connection: rows[0] || null });
}

// This credential is understood exclusively by the private board route.
export async function authorizeAssistant(client, token, profileOnly, body) {
  if (!/^cfboard_[0-9a-f]{64}$/.test(token)) return json({ error: "Invalid connection." }, 401);
  const digest = createHash("sha256").update(token).digest("hex");
  const result = await client.query(
    "SELECT singleton FROM cf_board_assistant WHERE fingerprint=$1 AND expires_at>now()", [digest]
  );
  if (!result.rows.length) return json({ error: "Connect this device from the owner's Team menu." }, 401);
  if (profileOnly || (body && !["create","update","list_replies","reply"].includes(body.action)) ||
      (body?.action === "reply" && body.kind !== "comment")) {
    return json({ error: "This connection only supports board reads, card edits and comments." }, 403);
  }
  return null;
}
