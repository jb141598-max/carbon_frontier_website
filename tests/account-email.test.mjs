import assert from "node:assert/strict";
import test from "node:test";
import { OAuth2Client } from "google-auth-library";
import { accountEmail, PRIMARY_EMAIL, SCHOOL_EMAIL } from "../netlify/functions/_shared/account-email.mjs";
import { resolveIdentity } from "../netlify/functions/_shared/profiles.mjs";
import { maskIdentities } from "../netlify/functions/_shared/private-identities.mjs";
import {
  createWikiSessionToken, verifyWikiSessionToken, verifyGoogleRequest, loadAccessState, createViewer,
} from "../netlify/functions/_shared/wiki-security.mjs";

test("only the exact school address is an alias, including when entered as a staff target", async () => {
  assert.equal(accountEmail(" " + SCHOOL_EMAIL.toUpperCase()), PRIMARY_EMAIL);
  assert.equal(await resolveIdentity(null, SCHOOL_EMAIL), PRIMARY_EMAIL);
  for (const other of ["jb14296@gmail.com", "other@bullischarterschool.com", SCHOOL_EMAIL + ".example"]) {
    assert.equal(accountEmail(other), other);
  }
  const state = await loadAccessState({ query: async sql => ({
    rows: sql.includes("FROM wiki_members") ? [PRIMARY_EMAIL, SCHOOL_EMAIL].map(email => ({email,role:"owner"})) : [],
  }) });
  assert.equal(state.members.filter(m => [PRIMARY_EMAIL, SCHOOL_EMAIL].includes(m.email)).length, 1);
  const viewer = createViewer(state, {email:SCHOOL_EMAIL});
  assert.equal(viewer.email, PRIMARY_EMAIL);
  assert.equal(viewer.role, "owner");
});

test("existing verified password sessions use the same profile", () => {
  const previous = process.env.WIKI_AUTH_SECRET;
  process.env.WIKI_AUTH_SECRET = "local-test-session-only-".repeat(2);
  try {
    for (const email of [PRIMARY_EMAIL, SCHOOL_EMAIL]) {
      const token = createWikiSessionToken({email});
      assert.equal(verifyWikiSessionToken(token).email, PRIMARY_EMAIL);
    }
  } finally {
    if (previous === undefined) delete process.env.WIKI_AUTH_SECRET;
    else process.env.WIKI_AUTH_SECRET = previous;
  }
});

test("Google sign-in requires a verified address before alias resolution", async t => {
  let verified = false;
  t.mock.method(OAuth2Client.prototype, "verifyIdToken", async () => ({
    getPayload: () => ({ email: SCHOOL_EMAIL, email_verified: verified }),
  }));
  const request = new Request("https://example.org", {headers:{authorization:"Bearer local-test"}});
  assert.equal((await verifyGoogleRequest(request)).status, 401);
  verified = true;
  assert.equal((await verifyGoogleRequest(request)).account.email, PRIMARY_EMAIL);
});

test("historic activity for both addresses shares the primary privacy setting", async () => {
  const history = { actor: SCHOOL_EMAIL, authorEmail: PRIMARY_EMAIL };
  await maskIdentities(history, {query: async (_, args) => {
    assert.deepEqual(args, [[PRIMARY_EMAIL]]);
    return {rows:[{email:PRIMARY_EMAIL,username:"SharedName"}]};
  }});
  assert.deepEqual(history, {actor:"@SharedName", authorEmail:"@SharedName"});
});
