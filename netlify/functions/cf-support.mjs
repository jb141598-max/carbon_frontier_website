import { createHash, timingSafeEqual } from "node:crypto";
import { getDatabase } from "@netlify/database";
import { deliverPush } from "./_shared/board-notifications.mjs";
import { receiveSupport } from "./_shared/support.mjs";
import { appendAudit } from "./_shared/moderator-audit.mjs";
import { releaseReport } from "./_shared/releases.mjs";

export const config = { path: "/api/cf-support" };
// Only the digest is deployed here. The random bearer credential lives in Roblox Secrets.
const expected = Buffer.from("792a3c52cd172715ac09ab7e1331f80002c51404be5f56c72a8a35557ea80bed", "hex");
let db;
const pool = () => (db ||= getDatabase()).pool;
// A heartbeat cache hit doesn't need a database handle at all.
const reports = {query:(...args)=>pool().query(...args)};

export default async function handler(request) {
  if (request.method !== "POST") return new Response(null, { status: 405 });
  const supplied = request.headers.get("x-cf-support");
  if (!supplied || !timingSafeEqual(createHash("sha256").update(supplied).digest(), expected)) {
    return new Response(null, { status: 401 });
  }
  const body = await request.json().catch(() => null);
  try {
    const result = body?.action === "audit" ? await appendAudit(pool(), body.events)
      : body?.action === "releaseStatus" ? await releaseReport(reports,body)
      : await receiveSupport(pool(), body, deliverPush);
    result.headers.set("Cache-Control", "no-store");
    return result;
  } catch {
    return new Response(null, { status: 503 });
  }
}
