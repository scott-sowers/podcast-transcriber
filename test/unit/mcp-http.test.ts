import assert from "node:assert/strict";
import http from "node:http";
import { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { EmbedderRegistry } from "../../src/embeddings/registry.js";
import { MemoryStore } from "../../src/memory-db/store.js";
import { AnyOfAuthenticator, StaticTokenAuthenticator } from "../../src/mcp/auth.js";
import { createRequestListener } from "../../src/mcp/http.js";
import { Logger } from "../../src/mcp/logger.js";
import { SearchService } from "../../src/mcp/search-service.js";
import { createMcpServer } from "../../src/mcp/server.js";
import { COLLECTIONS, FakeEmbedder, hit } from "../helpers/fakes.js";

const TOKEN = "unit-test-token-0123456789abcdef";
const SECRET_QUERY = "very-private-query-text";
const SECRET_DOC = "PRIVATE-TRANSCRIPT-CONTENT";

const logLines: string[] = [];
const logger: Logger = {
  info: (event, fields) => logLines.push(JSON.stringify({ event, ...fields })),
  error: (event, fields) => logLines.push(JSON.stringify({ event, ...fields }))
};

let server: http.Server;
let base: string;

before(async () => {
  const store = {
    listCollections: async () => COLLECTIONS,
    collectionStats: async () =>
      COLLECTIONS.map((c) => ({ name: c.name, dimension: c.dimension, distance_metric: c.distance_metric, embedding_model: c.embedding_model, chunks: 5, last_updated: null })),
    searchSemantic: async () => [{ ...hit("30mpc", "a1", 0.9), document: SECRET_DOC }],
    searchKeyword: async () => [],
    getDocuments: async () => ({ rows: [], total: 0 })
  } as unknown as MemoryStore;
  const registry = new EmbedderRegistry();
  registry.forCollection = (c) => new FakeEmbedder(c.dimension === 384 ? "all-MiniLM-L6-v2" : "text-embedding-ada-002", c.dimension);
  const service = new SearchService(store, registry);

  server = http.createServer(
    createRequestListener({
      authenticator: new AnyOfAuthenticator([new StaticTokenAuthenticator(TOKEN)]),
      createServer: () => createMcpServer(service, logger),
      logger
    })
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
  server.close();
});

const MCP_HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream" };
const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } }
};

async function post(path: string, headers: Record<string, string> = {}) {
  return fetch(`${base}${path}`, { method: "POST", headers: { ...MCP_HEADERS, ...headers }, body: JSON.stringify(INITIALIZE) });
}

test("health check is unauthenticated and reveals only 'ok'", async () => {
  const res = await fetch(`${base}/healthz`);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "ok");
});

test("unauthenticated and wrongly authenticated requests get a bare 404, never 401", async () => {
  const attempts: [string, RequestInit][] = [
    ["/mcp", { method: "POST", headers: MCP_HEADERS, body: JSON.stringify(INITIALIZE) }],
    ["/mcp", { method: "POST", headers: { ...MCP_HEADERS, authorization: "Bearer wrong" }, body: "{}" }],
    ["/mcp?token=wrong", { method: "POST", headers: MCP_HEADERS, body: "{}" }],
    ["/mcp", { method: "GET" }],
    ["/mcp", { method: "DELETE" }],
    ["/.well-known/oauth-authorization-server", { method: "GET" }],
    ["/.well-known/oauth-protected-resource/mcp", { method: "GET" }],
    ["/.well-known/openid-configuration", { method: "GET" }],
    ["/register", { method: "POST", body: "{}" }],
    ["/authorize", { method: "GET" }],
    ["/token", { method: "POST", body: "" }],
    ["/", { method: "GET" }],
    ["/healthz", { method: "POST" }]
  ];
  for (const [path, init] of attempts) {
    const res = await fetch(`${base}${path}`, init);
    assert.equal(res.status, 404, `${init.method} ${path}`);
    assert.equal(res.headers.get("www-authenticate"), null, `${path} must not challenge`);
    assert.equal(await res.text(), "Not Found");
  }
});

test("authenticated requests to other paths are also 404, and GET /mcp is 405", async () => {
  const auth = { authorization: `Bearer ${TOKEN}` };
  assert.equal((await fetch(`${base}/.well-known/oauth-authorization-server`, { headers: auth })).status, 404);
  assert.equal((await fetch(`${base}/other`, { headers: auth })).status, 404);
  const get = await fetch(`${base}/mcp`, { headers: auth });
  assert.equal(get.status, 405);
  assert.equal(get.headers.get("allow"), "POST");
});

test("the token is accepted as Bearer, X-API-Key and ?token=", async () => {
  assert.equal((await post("/mcp", { authorization: `Bearer ${TOKEN}` })).status, 200);
  assert.equal((await post("/mcp", { "x-api-key": TOKEN })).status, 200);
  assert.equal((await post(`/mcp?token=${TOKEN}`)).status, 200);
});

test("malformed and oversized bodies from authenticated callers are rejected cleanly", async () => {
  const auth = { authorization: `Bearer ${TOKEN}` };
  const bad = await fetch(`${base}/mcp`, { method: "POST", headers: { ...MCP_HEADERS, ...auth }, body: "{not json" });
  assert.equal(bad.status, 400);
  const big = await fetch(`${base}/mcp`, { method: "POST", headers: { ...MCP_HEADERS, ...auth }, body: "x".repeat(1024 * 1024 + 10) });
  assert.equal(big.status, 413);
});

test("every tool is listed and callable through a real MCP client", async () => {
  const connections: { requestInit: { headers: Record<string, string> } }[] = [
    { requestInit: { headers: { authorization: `Bearer ${TOKEN}` } } },
    { requestInit: { headers: { "x-api-key": TOKEN } } }
  ];
  for (const connect of connections) {
    const client = new Client({ name: "test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), connect));
    const tools = (await client.listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual(tools, ["get_documents", "keyword_search", "list_collections", "semantic_search"]);
    for (const tool of (await client.listTools()).tools) {
      assert.equal(tool.annotations?.readOnlyHint, true, `${tool.name} must be read-only`);
    }
    await client.close();
  }

  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp?token=${TOKEN}`)));
  const result = await client.callTool({ name: "semantic_search", arguments: { query: SECRET_QUERY, collections: ["30mpc"] } });
  assert.notEqual(result.isError, true);
  assert.match((result.content as { text: string }[])[0].text, new RegExp(SECRET_DOC));
  await client.close();
});

test("logs never contain the token, the query string, query text or document content", () => {
  const all = logLines.join("\n");
  assert.ok(logLines.length > 5, "expected request logs to exist");
  for (const forbidden of [TOKEN, SECRET_QUERY, SECRET_DOC, "token=", "Bearer", "authorization", "x-api-key"]) {
    assert.ok(!all.toLowerCase().includes(forbidden.toLowerCase()), `log leaked ${forbidden}`);
  }
  assert.ok(logLines.some((l) => l.includes('"route":"healthz"')));
});
