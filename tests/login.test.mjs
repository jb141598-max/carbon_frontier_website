import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const page = readFileSync(new URL("../wiki-login.html", import.meta.url), "utf8");
const code = readFileSync(new URL("../wiki-login.js", import.meta.url), "utf8");

function loginPage(fetch, destination = "/board?card=12#replies") {
  const state = {};
  const elements = {};
  for (const [, id] of page.matchAll(/\bid="([^"]+)"/g)) {
    elements[id] = {
      classList: { toggle() {} }, querySelectorAll: () => [], reset() {}, focus() {},
      replaceChildren() {}, addEventListener(type, fn) { this[type] = fn; },
    };
  }
  const document = {
    head: { append(script) { state.script = script; } }, createElement: () => ({}),
    getElementById: id => elements[id], querySelectorAll: () => [],
    querySelector: () => ({ content: page.match(/google-signin-client_id" content="([^"]+)"/)[1] }),
  };
  const id = {
    initialize(config) { state.signIn = config.callback; },
    renderButton(slot) { state.slot = slot; },
  };
  const location = {
    origin: "https://carbonfrontier.net", search: "?return=" + encodeURIComponent(destination),
    assign(path) { state.destination = path; },
  };
  const localStorage = { setItem(key, data) { state.session = JSON.parse(data); } };
  runInNewContext(code, { document, window: { google: { accounts: { id } } }, location,
    URL, URLSearchParams, localStorage, fetch });
  return { state, elements };
}

const viewer = { authenticated: true, email: "primary@example.com" };

test("Google sign-in saves the server-confirmed account and returns to the requested card", async () => {
  const { state, elements } = loginPage(async (path, options) => {
    assert.equal(options.headers.authorization, "Bearer mock-id");
    return Response.json(path === "/api/wiki-access" ? { viewer } : { username: "Player" });
  });
  assert.equal(state.script.src, "https://accounts.google.com/gsi/client");
  state.script.onload();
  assert.equal(state.slot, elements["google-signin"]);
  await state.signIn({ credential: "mock-id" });
  assert.equal(state.session.email, viewer.email);
  assert.equal(state.session.authMethod, "google");
  assert.equal(state.session.idToken, "mock-id");
  assert.equal(state.destination, "/board?card=12#replies");
});

test("a rejected Google credential leaves the login form usable without saving a session", async () => {
  const { state, elements } = loginPage(async () => Response.json({ error: "Rejected" }, { status: 401 }));
  state.script.onload();
  await state.signIn({ credential: "invalid" });
  assert.equal(state.session, undefined);
  assert.equal(state.destination, undefined);
  assert.equal(elements["login-feedback"].textContent, "Rejected");
  assert.equal(elements["google-signin"].inert, false);
});

test("missing username prompts once and honors email visibility before completing sign-in", async () => {
  const { state, elements } = loginPage(async (path, options) => {
    if (path === "/api/wiki-access") return Response.json({ viewer });
    if (options.method === "GET") return Response.json({ username: "", hideEmail: true });
    const data = JSON.parse(options.body);
    assert.deepEqual(data, { username: "FactoryPlayer", hideEmail: false });
    return Response.json(data);
  });
  state.script.onload();
  await state.signIn({ credential: "mock-id" });
  assert.equal(state.session, undefined);
  assert.equal(elements["google-profile-form"].hidden, false);
  assert.equal(elements["google-hide-email"].checked, true);
  elements["google-username"].value = "FactoryPlayer";
  elements["google-hide-email"].checked = false;
  await elements["google-profile-form"].submit({ preventDefault() {} });
  assert.equal(state.destination, "/board?card=12#replies");
});

test("password login still works when Google is blocked and external returns are ignored", async () => {
  const { state, elements } = loginPage(async () => Response.json({ account: viewer, token: "session" }),
    "https://carbonfrontier.net//example.org");
  state.script.onerror();
  const form = elements["login-form"];
  await form.submit({ currentTarget: form, preventDefault() {} });
  assert.equal(state.session.authMethod, "password");
  assert.equal(state.destination, "/wiki");
});
