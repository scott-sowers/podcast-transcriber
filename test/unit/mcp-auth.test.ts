import assert from "node:assert/strict";
import { test } from "node:test";
import { AnyOfAuthenticator, Authenticator, safeEqual, StaticTokenAuthenticator } from "../../src/mcp/auth.js";

const TOKEN = "t".repeat(40);
const req = (headers: Record<string, string> = {}, query = "") => ({
  headers,
  query: new URLSearchParams(query)
});

test("fails closed without a usable secret", () => {
  assert.throws(() => new StaticTokenAuthenticator(undefined), /MCP_AUTH_TOKEN is not set/);
  assert.throws(() => new StaticTokenAuthenticator(""), /MCP_AUTH_TOKEN is not set/);
  assert.throws(() => new StaticTokenAuthenticator("   "), /MCP_AUTH_TOKEN is not set/);
  assert.throws(() => new StaticTokenAuthenticator("short"), /at least 16/);
});

test("accepts the token as Bearer, X-API-Key or ?token=", () => {
  const auth = new StaticTokenAuthenticator(TOKEN);
  assert.equal(auth.authenticate(req({ authorization: `Bearer ${TOKEN}` })), true);
  assert.equal(auth.authenticate(req({ authorization: `bearer ${TOKEN}` })), true);
  assert.equal(auth.authenticate(req({ "x-api-key": TOKEN })), true);
  assert.equal(auth.authenticate(req({}, `token=${TOKEN}`)), true);
});

test("rejects missing, wrong, partial and wrongly-scheme'd credentials", () => {
  const auth = new StaticTokenAuthenticator(TOKEN);
  assert.equal(auth.authenticate(req()), false);
  assert.equal(auth.authenticate(req({ authorization: "Bearer nope" })), false);
  assert.equal(auth.authenticate(req({ authorization: `Basic ${TOKEN}` })), false);
  assert.equal(auth.authenticate(req({ authorization: TOKEN })), false);
  assert.equal(auth.authenticate(req({ "x-api-key": TOKEN.slice(1) })), false);
  assert.equal(auth.authenticate(req({ "x-api-key": `${TOKEN}x` })), false);
  assert.equal(auth.authenticate(req({}, "token=")), false);
  assert.equal(auth.authenticate(req({}, "api_key=" + TOKEN)), false);
});

test("a valid token in any one place is enough even if another place is wrong", () => {
  const auth = new StaticTokenAuthenticator(TOKEN);
  assert.equal(auth.authenticate(req({ authorization: "Bearer wrong", "x-api-key": TOKEN })), true);
});

test("safeEqual is exact for different lengths and contents", () => {
  assert.equal(safeEqual("abc", "abc"), true);
  assert.equal(safeEqual("abc", "abd"), false);
  assert.equal(safeEqual("abc", "abcd"), false);
  assert.equal(safeEqual("", ""), true);
});

test("authenticators compose, and an empty set accepts nothing", async () => {
  const yes: Authenticator = { authenticate: () => true };
  const no: Authenticator = { authenticate: () => false };
  assert.equal(await new AnyOfAuthenticator([]).authenticate(req()), false);
  assert.equal(await new AnyOfAuthenticator([no]).authenticate(req()), false);
  assert.equal(await new AnyOfAuthenticator([no, yes]).authenticate(req()), true);
});
