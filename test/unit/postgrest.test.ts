import assert from "node:assert/strict";
import { test } from "node:test";
import { PostgrestClient, PostgrestError } from "../../src/memory-db/postgrest.js";

const KEY = "super-secret-service-role-key";

function client(handler: (url: string, init: RequestInit) => Response | Promise<Response>, maxAttempts = 3) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, headers: init.headers as Record<string, string> });
    return handler(url, init);
  }) as unknown as typeof fetch;
  return { calls, client: new PostgrestClient({ url: "https://db.example.com/", serviceRoleKey: KEY, fetchImpl, maxAttempts, retryDelayMs: 1 }) };
}

test("sends the key in both apikey and Authorization headers under /rest/v1", async () => {
  const { client: c, calls } = client(() => Response.json([{ ok: 1 }]));
  await c.request("GET", "/memory_collections", { query: new URLSearchParams({ select: "name" }) });
  assert.equal(calls[0].url, "https://db.example.com/rest/v1/memory_collections?select=name");
  assert.equal(calls[0].headers.apikey, KEY);
  assert.equal(calls[0].headers.Authorization, `Bearer ${KEY}`);
});

test("retries transient failures and then succeeds", async () => {
  let n = 0;
  const { client: c, calls } = client(() => (++n < 3 ? new Response("bad gateway", { status: 502 }) : Response.json([])));
  await c.request("GET", "/x");
  assert.equal(calls.length, 3);
});

test("does not retry client errors, and errors never carry row details or the key", async () => {
  const { client: c, calls } = client(() =>
    Response.json(
      { code: "23514", message: "check constraint violated", details: `Failing row contains (SECRET TRANSCRIPT TEXT, ${KEY})` },
      { status: 400 }
    )
  );
  await assert.rejects(c.request("POST", "/memory_chunks", { body: [] }), (error: unknown) => {
    assert.ok(error instanceof PostgrestError);
    assert.equal(error.status, 400);
    assert.equal(error.code, "23514");
    assert.ok(!error.message.includes("SECRET TRANSCRIPT"));
    assert.ok(!error.message.includes(KEY));
    return true;
  });
  assert.equal(calls.length, 1);
});

test("network failures surface as a sanitized error after retries", async () => {
  const { client: c, calls } = client(() => {
    throw new TypeError(`fetch failed for ${KEY}`);
  }, 2);
  await assert.rejects(c.request("GET", "/x"), (error: unknown) => {
    assert.ok(error instanceof PostgrestError);
    assert.ok(!error.message.includes(KEY));
    assert.match(error.message, /network error/);
    return true;
  });
  assert.equal(calls.length, 2);
});

test("reads the exact total from Content-Range", async () => {
  const { client: c } = client(() => new Response("[]", { status: 206, headers: { "content-range": "0-9/37" } }));
  assert.equal((await c.request("GET", "/x")).total, 37);
});
