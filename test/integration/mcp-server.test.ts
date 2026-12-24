import assert from "node:assert/strict";
import http from "node:http";
import { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { EmbedderRegistry } from "../../src/embeddings/registry.js";
import { OpenAiEmbedder } from "../../src/embeddings/openai.js";
import { MiniLmEmbedder } from "../../src/embeddings/minilm.js";
import { AnyOfAuthenticator, StaticTokenAuthenticator } from "../../src/mcp/auth.js";
import { createRequestListener } from "../../src/mcp/http.js";
import { silentLogger } from "../../src/mcp/logger.js";
import { SearchService } from "../../src/mcp/search-service.js";
import { createMcpServer } from "../../src/mcp/server.js";
import { PostgrestClient, PostgrestError } from "../../src/memory-db/postgrest.js";
import { ChunkWrite, MemoryStore } from "../../src/memory-db/store.js";
import { FakeOpenAi, startFakeOpenAi } from "../helpers/fake-openai.js";
import { Stack, startStack, stackUnavailableReason } from "../helpers/stack.js";

const skip = stackUnavailableReason();
const TOKEN = "integration-token-0123456789abcdef";
const OPENAI_KEY = "sk-fake-valid-key-for-tests";

let stack: Stack;
let store: MemoryStore;
let openAiOk: FakeOpenAi;
let openAiRejecting: FakeOpenAi;
const listeners: http.Server[] = [];

type Variant = { client: Client; url: string };
const variants: Record<"ok" | "nokey" | "rejected", Variant> = {} as never;

const EPISODES = [
  { id: "ep1", topic: "volcanic eruptions magma and tectonic plates", published: "2024-03-01", slug: "30mpc" },
  { id: "ep2", topic: "negotiating enterprise software pricing with procurement", published: "2024-06-01", slug: "30mpc" },
  { id: "ep3", topic: "training neural networks on graphics processors", published: "2025-01-15", slug: "30mpc" }
];
const BOOKS = [
  { id: "book1", topic: "cold calling objection handling and discovery questions", slug: "sales-books" },
  { id: "book2", topic: "volcano hiking safety guide for beginners", slug: "sales-books" }
];
const MEETINGS = [
  { id: "mtg1", topic: "quarterly pricing review with the enterprise customer", slug: "meetings" },
  { id: "mtg2", topic: "volcano themed offsite planning and budget", slug: "meetings" }
];

function chunk(id: string, text: string, meta: Record<string, string | number | boolean>, embedding: number[]): ChunkWrite {
  return { chroma_id: id, document: text, metadata: meta, embedding };
}

async function serve(openAiBaseUrl: string, openAiApiKey: string | undefined): Promise<Variant> {
  const embedders = new EmbedderRegistry({ openAiApiKey, openAiBaseUrl });
  const service = new SearchService(store, embedders);
  const server = http.createServer(
    createRequestListener({
      authenticator: new AnyOfAuthenticator([new StaticTokenAuthenticator(TOKEN)]),
      createServer: () => createMcpServer(service, silentLogger),
      logger: silentLogger
    })
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  listeners.push(server);
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  const client = new Client({ name: "it", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${TOKEN}` } } }));
  return { client, url };
}

async function call(v: Variant, name: string, args: Record<string, unknown> = {}) {
  const result = await v.client.callTool({ name, arguments: args });
  const text = (result.content as { text: string }[])[0].text;
  return { isError: result.isError === true, text, json: result.isError ? undefined : JSON.parse(text) };
}

before(async () => {
  if (skip) return;
  stack = await startStack();
  store = new MemoryStore(new PostgrestClient({ url: stack.memory.url, serviceRoleKey: stack.memory.serviceRoleKey }));
  openAiOk = await startFakeOpenAi(OPENAI_KEY);
  openAiRejecting = await startFakeOpenAi(undefined);

  stack.sql(
    stack.memory,
    `insert into memory_collections (name, dimension, distance_metric, embedding_model) values
       ('30mpc', 384, 'l2', 'all-MiniLM-L6-v2'),
       ('sales-books', 384, 'cosine', 'all-MiniLM-L6-v2'),
       ('meeting-transcripts', 1536, 'cosine', 'text-embedding-ada-002')`
  );

  const minilm = new MiniLmEmbedder();
  const ada = new OpenAiEmbedder({ apiKey: OPENAI_KEY, model: "text-embedding-ada-002", dimension: 1536, baseUrl: openAiOk.url });

  const episodeChunks: ChunkWrite[] = [];
  for (const ep of EPISODES) {
    const texts = [1, 2, 3].map((n) => `${ep.topic}. Part ${n} of the discussion about ${ep.topic}.`);
    const vectors = await minilm.embed(texts);
    texts.forEach((t, i) =>
      episodeChunks.push(chunk(`30mpc::${ep.id}::chunk:${i + 1}`, t, { key: `30mpc::${ep.id}`, podcast_slug: ep.slug, published_at: ep.published, chunk_index: i + 1, chunk_count: 3, title: `Title ${ep.id}` }, vectors[i]))
    );
  }
  // chunk_index 10 checks numeric (not lexical) comparison.
  const [v10] = await minilm.embed(["tenth chunk about volcanic eruptions"]);
  episodeChunks.push(chunk("30mpc::ep1::chunk:10", "tenth chunk about volcanic eruptions", { key: "30mpc::ep1", podcast_slug: "30mpc", published_at: "2024-03-01", chunk_index: 10, chunk_count: 10, title: "Title ep1" }, v10));
  await store.upsertChunks("30mpc", 384, episodeChunks);

  const bookVectors = await minilm.embed(BOOKS.map((b) => b.topic));
  await store.upsertChunks("sales-books", 384, BOOKS.map((b, i) => chunk(b.id, b.topic, { podcast_slug: b.slug, chunk_index: 1 }, bookVectors[i])));

  const meetingVectors = await ada.embed(MEETINGS.map((m) => m.topic));
  await store.upsertChunks("meeting-transcripts", 1536, MEETINGS.map((m, i) => ({ chroma_id: m.id, document: m.topic, metadata: { meeting: m.id, attendee: "Pat", chunk_index: 1 }, embedding: meetingVectors[i] })));

  variants.ok = await serve(openAiOk.url, OPENAI_KEY);
  variants.nokey = await serve(openAiOk.url, undefined);
  variants.rejected = await serve(openAiRejecting.url, "sk-revoked-key");
  stack.memory.requests.length = 0;
});

after(async () => {
  for (const v of Object.values(variants)) await v?.client.close();
  for (const s of listeners) s.close();
  await openAiOk?.close();
  await openAiRejecting?.close();
  await stack?.stop();
});

test("list_collections reports counts, models and semantic availability", { skip }, async () => {
  const { json } = await call(variants.ok, "list_collections");
  const byName = Object.fromEntries(json.collections.map((c: { name: string }) => [c.name, c]));
  assert.equal(byName["30mpc"].chunks, 10);
  assert.equal(byName["sales-books"].chunks, 2);
  assert.equal(byName["meeting-transcripts"].chunks, 2);
  assert.equal(byName["30mpc"].distance_metric, "l2");
  assert.deepEqual(byName["30mpc"].semantic_search, { available: true });
  assert.deepEqual(byName["meeting-transcripts"].semantic_search, { available: true });

  const { json: noKey } = await call(variants.nokey, "list_collections");
  const mt = noKey.collections.find((c: { name: string }) => c.name === "meeting-transcripts");
  assert.equal(mt.semantic_search.available, false);
  assert.match(mt.semantic_search.reason, /OPENAI_API_KEY/);
});

test("semantic search on an l2 MiniLM collection finds the relevant chunk", { skip }, async () => {
  const { json } = await call(variants.ok, "semantic_search", { query: "tell me about volcanoes erupting", collections: ["30mpc"], limit: 3 });
  assert.match(json.results[0].id, /^30mpc::ep1::chunk:/);
  assert.equal(json.results[0].collection, "30mpc");
  assert.ok(json.results[0].similarity > json.results[2].similarity);
  assert.ok(json.results[0].distance < json.results[2].distance);
  assert.ok(json.results[0].document.length > 0);
  assert.equal(json.partial, undefined);
});

test("collections sharing a model but not a metric are searched together and merged by similarity", { skip }, async () => {
  const { json } = await call(variants.ok, "semantic_search", { query: "volcano", collections: ["30mpc", "sales-books"], limit: 10 });
  assert.equal(json.searched.length, 1);
  assert.deepEqual(json.searched[0].collections.sort(), ["30mpc", "sales-books"]);
  const sims: number[] = json.results.map((r: { similarity: number }) => r.similarity);
  assert.deepEqual(sims, [...sims].sort((a, b) => b - a));
  assert.ok(new Set(json.results.map((r: { collection: string }) => r.collection)).size === 2);
});

test("searching across collections with different embedding models works", { skip }, async () => {
  const { json } = await call(variants.ok, "semantic_search", { query: "volcano", limit: 6 });
  assert.equal(json.searched.length, 2);
  assert.deepEqual(json.searched.map((s: { embedding_model: string }) => s.embedding_model).sort(), ["all-MiniLM-L6-v2", "text-embedding-ada-002"]);
  const collections = new Set(json.results.map((r: { collection: string }) => r.collection));
  assert.ok(collections.has("meeting-transcripts") && collections.has("30mpc"));
  assert.equal(json.partial, undefined);
  assert.ok(openAiOk.requests.every((r) => r.authorized && r.model === "text-embedding-ada-002"));
});

test("the database itself refuses mixed dimensions, which is why the server splits by model", { skip }, async () => {
  const embedding = new Array(384).fill(0.05);
  await assert.rejects(
    store.searchSemantic({ embedding, collections: ["30mpc", "meeting-transcripts"], limit: 3 }),
    (error: unknown) => error instanceof PostgrestError && /mix dimensions/.test(error.message)
  );
});

test("a missing OpenAI key degrades only meeting-transcripts", { skip }, async () => {
  const only = await call(variants.nokey, "semantic_search", { query: "pricing", collections: ["meeting-transcripts"] });
  assert.equal(only.isError, true);
  assert.match(only.text, /OPENAI_API_KEY is not configured/);

  const all = await call(variants.nokey, "semantic_search", { query: "volcano" });
  assert.equal(all.isError, false);
  assert.equal(all.json.partial, true);
  assert.deepEqual(all.json.errors[0].collections, ["meeting-transcripts"]);
  assert.ok(all.json.results.length > 0);
  assert.ok(all.json.results.every((r: { collection: string }) => r.collection !== "meeting-transcripts"));

  const keyword = await call(variants.nokey, "keyword_search", { query: "pricing", collections: ["meeting-transcripts"] });
  assert.equal(keyword.isError, false);
  assert.equal(keyword.json.results[0].id, "mtg1");
});

test("a rejected OpenAI key is reported clearly without leaking the key or provider text", { skip }, async () => {
  const only = await call(variants.rejected, "semantic_search", { query: "pricing", collections: ["meeting-transcripts"] });
  assert.equal(only.isError, true);
  assert.match(only.text, /rejected the configured OPENAI_API_KEY \(HTTP 401\)/);
  assert.ok(!only.text.includes("sk-revoked-key") && !only.text.includes("Incorrect API key"));

  const all = await call(variants.rejected, "semantic_search", { query: "volcano" });
  assert.equal(all.json.partial, true);
  assert.ok(all.json.results.length > 0);
});

test("metadata filters work in semantic search, including operators", { skip }, async () => {
  const eq = await call(variants.ok, "semantic_search", { query: "discussion", collections: ["30mpc"], metadata_filter: { key: "30mpc::ep2" }, limit: 10 });
  assert.equal(eq.isError, false, eq.text);
  assert.equal(eq.json.results.length, 3);
  assert.ok(eq.json.results.every((r: { metadata: { key: string } }) => r.metadata.key === "30mpc::ep2"));

  const range = await call(variants.ok, "semantic_search", {
    query: "discussion",
    collections: ["30mpc"],
    metadata_filter: { $and: [{ published_at: { $gte: "2024-06-01" } }, { chunk_index: { $lte: 2 } }] },
    limit: 20
  });
  assert.deepEqual(range.json.results.map((r: { id: string }) => r.id).sort(), ["30mpc::ep2::chunk:1", "30mpc::ep2::chunk:2", "30mpc::ep3::chunk:1", "30mpc::ep3::chunk:2"]);

  const invalid = await call(variants.ok, "semantic_search", { query: "x", metadata_filter: { title: { $regex: "a" } } });
  assert.equal(invalid.isError, true);
  assert.match(invalid.text, /Invalid metadata_filter: unsupported operator \$regex/);

  const contains = await call(variants.ok, "semantic_search", { query: "volcano", collections: ["30mpc"], document_contains: "tenth chunk" });
  assert.deepEqual(contains.json.results.map((r: { id: string }) => r.id), ["30mpc::ep1::chunk:10"]);
});

test("keyword search ranks, scopes and filters", { skip }, async () => {
  const all = await call(variants.ok, "keyword_search", { query: "volcano" });
  assert.equal(all.isError, false, all.text);
  const hitCollections = new Set(all.json.results.map((r: { collection: string }) => r.collection));
  assert.ok(hitCollections.has("sales-books") && hitCollections.has("meeting-transcripts"));

  const scoped = await call(variants.ok, "keyword_search", { query: "pricing", collections: ["30mpc"] });
  assert.ok(scoped.json.results.every((r: { collection: string }) => r.collection === "30mpc"));
  assert.ok(scoped.json.results.length >= 1 && scoped.json.results[0].rank > 0);

  const excluded = await call(variants.ok, "keyword_search", { query: "volcano -hiking", collections: ["sales-books"] });
  assert.equal(excluded.json.results.length, 0);

  const filtered = await call(variants.ok, "keyword_search", { query: "volcano", collections: ["30mpc"], metadata_filter: { published_at: { $lt: "2024-01-01" } } });
  assert.equal(filtered.json.results.length, 0);

  const unknown = await call(variants.ok, "keyword_search", { query: "volcano", collections: ["nope"] });
  assert.equal(unknown.isError, true);
  assert.match(unknown.text, /Unknown collection\(s\): nope/);
});

test("get_documents fetches by id, by filter, with paging and numeric comparison", { skip }, async () => {
  const byId = await call(variants.ok, "get_documents", { ids: ["30mpc::ep2::chunk:1", "book1"] });
  assert.deepEqual(byId.json.documents.map((d: { id: string }) => d.id).sort(), ["30mpc::ep2::chunk:1", "book1"]);
  assert.equal(byId.json.total, 2);
  assert.equal(byId.json.next_offset, null);
  assert.ok(byId.json.documents[0].created_at);

  const scopedId = await call(variants.ok, "get_documents", { ids: ["book1"], collections: ["30mpc"] });
  assert.equal(scopedId.json.documents.length, 0);

  const page1 = await call(variants.ok, "get_documents", { collections: ["30mpc"], limit: 4 });
  assert.equal(page1.json.total, 10);
  assert.equal(page1.json.documents.length, 4);
  assert.equal(page1.json.next_offset, 4);
  const page2 = await call(variants.ok, "get_documents", { collections: ["30mpc"], limit: 4, offset: 4 });
  const page3 = await call(variants.ok, "get_documents", { collections: ["30mpc"], limit: 4, offset: 8 });
  assert.equal(page3.json.next_offset, null);
  const seen = [...page1.json.documents, ...page2.json.documents, ...page3.json.documents].map((d: { id: string }) => d.id);
  assert.equal(new Set(seen).size, 10);

  const numeric = await call(variants.ok, "get_documents", { collections: ["30mpc"], metadata_filter: { chunk_index: { $gt: 9 } } });
  assert.deepEqual(numeric.json.documents.map((d: { id: string }) => d.id), ["30mpc::ep1::chunk:10"]);

  const dates = await call(variants.ok, "get_documents", { metadata_filter: { published_at: { $gte: "2024-06-01", $lt: "2025-01-01" } }, limit: 50 });
  assert.equal(dates.json.total, 3);

  const complex = await call(variants.ok, "get_documents", {
    collections: ["30mpc"],
    metadata_filter: { $or: [{ key: { $in: ["30mpc::ep1", "30mpc::ep3"] } }, { title: "Title ep2" }], chunk_index: { $ne: 1 } },
    limit: 50
  });
  assert.equal(complex.json.total, 7);

  const nin = await call(variants.ok, "get_documents", { collections: ["30mpc"], metadata_filter: { key: { $nin: ["30mpc::ep1", "30mpc::ep2"] } }, limit: 50 });
  assert.equal(nin.json.total, 3);

  const tricky = await call(variants.ok, "get_documents", { metadata_filter: { title: 'a "quoted", (tricky) title' } });
  assert.equal(tricky.json.total, 0);

  const truncated = await call(variants.ok, "get_documents", { ids: ["book1"], document_max_chars: 10 });
  assert.equal(truncated.json.documents[0].document.length, 10);
  assert.equal(truncated.json.documents[0].document_truncated, true);
  assert.ok(truncated.json.documents[0].document_length > 10);

  const full = await call(variants.ok, "get_documents", { ids: ["book1"] });
  assert.equal(full.json.documents[0].document_truncated, false);
});

test("the server only ever reads: no writes reach the vector database", { skip }, () => {
  assert.ok(stack.memory.requests.length > 20);
  for (const r of stack.memory.requests) {
    const read = r.method === "GET" || (r.method === "POST" && r.path.startsWith("/rest/v1/rpc/search_memory"));
    assert.ok(read, `${r.method} ${r.path}`);
    assert.ok(r.hadApikey && r.hadBearer);
  }
});

test("unauthenticated MCP requests never reach the database", { skip }, async () => {
  const before = stack.memory.requests.length;
  const res = await fetch(variants.ok.url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_collections", arguments: {} } })
  });
  assert.equal(res.status, 404);
  assert.equal(stack.memory.requests.length, before);
});
