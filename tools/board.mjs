// Run from this checkout with Node 22+. Keep device credentials outside the published directory.
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { discordSource } from "../netlify/functions/_shared/board-assistant.mjs";

const origin = "https://carbonfrontier.net";
const file = new URL("../../.cf-board-device", import.meta.url);
const [command, idString, value] = process.argv.slice(2);
function device() {
  if (command === "pair") {
    try {
      writeFileSync(file, "cfboard_" + randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600 });
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
  }
  const token = readFileSync(file, "utf8").trim();
  if (!/^cfboard_[0-9a-f]{64}$/.test(token)) throw Error("Invalid local device file.");
  return token;
}

async function api(body) {
  const response = await fetch(origin + "/api/team-board", {
    method: body ? "POST" : "GET",
    redirect: "error",
    signal: AbortSignal.timeout(25000),
    headers: { authorization: "Bearer " + device(), "content-type": "application/json" },
    body: body && JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw Error(response.status + " " + (data.error || "Board request failed."));
  return data;
}

function input() {
  const fields = JSON.parse(readFileSync(0, "utf8"));
  const editable = ["title","description","status","category","priority","assignee","targets","flagged","discord_url"];
  if (!fields || typeof fields !== "object" || !Object.keys(fields).length ||
      !Object.keys(fields).every(k => editable.includes(k))) throw Error("Supply editable card fields as JSON on stdin.");
  if (fields.discord_url) {
    fields.discord_url = discordSource(fields.discord_url);
    if (!fields.discord_url) throw Error("Invalid Discord server message link.");
  }
  if (fields.assignee) fields.targets = [];
  if (fields.targets?.length) fields.assignee = null;
  return fields;
}

async function run() {
  if (command === "pair") {
    const code = createHash("sha256").update(device()).digest("hex");
    return { device: code.slice(0,12), approval: origin + "/board#connect-codex=" + code };
  }
  if (command === "list") return api();
  if (command === "create" || command === "report") {
    const data = input();
    if (command === "report") {
      data.flagged ??= true;
      const board = await api();
      if (data.discord_url) {
        const duplicate = board.cards.find(c => c.discord_url === data.discord_url || c.description.includes(data.discord_url));
        if (duplicate) return { existing: duplicate.id, url: origin + "/board?card=" + duplicate.id };
      }
      data.status ??= board.columns.find(c => /possible bugs/i.test(c.name))?.name;
      data.category ??= board.options.find(o => o.kind === "category" && /^bugs?$/i.test(o.name))?.name;
      data.priority ??= board.options.find(o => o.kind === "priority" && /^normal$/i.test(o.name))?.name;
      if (!data.status || !data.category || !data.priority) throw Error("Check list and specify status, category and priority.");
    }
    const result = await api({ ...data, action: "create" });
    return { ...result, url: origin + "/board?card=" + result.id };
  }
  const id = Number(idString);
  if (!Number.isSafeInteger(id) || id < 1) throw Error("Use pair, list, create, report, edit ID VERSION, flag ID on|off, replies ID [before] or comment ID.");
  if (command === "replies") return api({ action: "list_replies", cardId: id, before: value ? Number(value) : undefined });
  if (command === "comment") return api({ action: "reply", cardId: id, kind: "comment", message: readFileSync(0,"utf8") });
  if (command !== "edit" && command !== "flag") throw Error("Unknown command.");
  const card = (await api()).cards.find(c => c.id === id);
  if (!card) throw Error("Card not found.");
  if (command === "flag" && !["on","off"].includes(value)) throw Error("Specify on or off.");
  if (command === "edit" && card.version !== Number(value)) throw Error("Read the current card version before editing.");
  const changes = command === "flag" ? { flagged: value === "on" } : input();
  return api({ ...card, ...changes, action: "update" });
}

try { console.log(JSON.stringify(await run(), null, 2)); }
catch (e) { console.error(e.code === "ENOENT" ? "Run pair to connect this workspace." : e.message); process.exitCode = 1; }
