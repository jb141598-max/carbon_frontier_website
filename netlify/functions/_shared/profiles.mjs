import { accountEmail } from "./account-email.mjs";

export function usernameOf(value) {
  const name = typeof value === "string" ? value.trim() : "";
  return /^[A-Za-z0-9_]{3,24}$/.test(name) ? name : null;
}
export const usernameError = "Use 3 to 24 letters, numbers or underscores for your username.";
export const nameTaken = "That username is taken. Choose another one.";
export const displayName = row => row.username || "member-" + row.id;

export async function resolveIdentity(client, value) {
  const key = String(value || "").trim().toLowerCase();
  if (!key.startsWith("@")) return accountEmail(key);
  const result = await client.query(
    "SELECT email FROM cf_profiles WHERE lower(username)=$1 OR 'member-' || id::text=$1",
    [key.slice(1)]
  );
  return accountEmail(result.rows[0]?.email);
}
