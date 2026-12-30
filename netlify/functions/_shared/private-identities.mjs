import { accountEmail } from "./account-email.mjs";
import { getDatabase } from "@netlify/database";
import { displayName } from "./profiles.mjs";

// Legacy wiki tools use email as their account identifier. Replace it at the
// response boundary, after permission checks, including in audit/backup rows.
export async function maskIdentities(payload, pool) {
  const fields = new Map();
  function visit(obj) {
    if (!obj || typeof obj !== "object") return;
    for (const [key, value] of Object.entries(obj)) {
      if (obj === payload && key === "viewer" && value?.authenticated) continue;
      if (typeof value === "object") visit(value);
      if (typeof value !== "string" || !value.includes("@") ||
          !/(email|by|actor|author|author_?name)$/i.test(key)) continue;
      const email = accountEmail(value);
      if (email !== value.trim().toLowerCase()) obj[key] = email;
      if (!fields.has(email)) fields.set(email, []);
      fields.get(email).push([obj,key]);
    }
  }
  visit(payload);
  if (!fields.size) return;
  const { rows } = await pool.query(
    "SELECT id,email,username FROM cf_profiles WHERE hide_email AND email=ANY($1::text[])",
    [[...fields.keys()]]
  );
  for (const row of rows) {
    for (const [obj,key] of fields.get(row.email)) obj[key] = "@" + displayName(row);
  }
}

let database;
export function privateIdentities(handler) {
  return async function handle(request, context) {
    const response = await handler(request, context);
    if (!response.ok || !response.headers.get("content-type")?.includes("application/json")) return response;
    try {
      const data = await response.json();
      database ||= getDatabase();
      await maskIdentities(data, database.pool);
      const headers = new Headers(response.headers);
      headers.set("cache-control", "no-store");
      headers.delete("content-length");
      return new Response(JSON.stringify(data), { status: response.status, headers });
    } catch (err) {
      console.error("Account visibility lookup failed", err.code);
      return Response.json({ error: "Account visibility unavailable. Try again later." }, { status: 503 });
    }
  };
}
