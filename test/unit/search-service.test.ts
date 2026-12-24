import assert from "node:assert/strict";
import { test } from "node:test";
import { EmbedderRegistry } from "../../src/embeddings/registry.js";
import { EmbeddingUnavailableError } from "../../src/embeddings/types.js";
import { MemoryStore } from "../../src/memory-db/store.js";
import { SearchService, ToolError } from "../../src/mcp/search-service.js";
import { COLLECTIONS, FakeEmbedder, hit } from "../helpers/fakes.js";

type SemanticCall = { embedding: number[]; collections: string[] };

function setup(options: { openAi?: FakeEmbedder; local?: FakeEmbedder } = {}) {
  const local = options.local ?? new FakeEmbedder("all-MiniLM-L6-v2", 384);
  const openAi = options.openAi ?? new FakeEmbedder("text-embedding-ada-002", 1536);
  const semanticCalls: SemanticCall[] = [];

  const store = {
    listCollections: async () => COLLECTIONS,
    searchSemantic: async (args: SemanticCall) => {
      semanticCalls.push(args);
      return args.collections.includes("meeting-transcripts")
        ? [hit("meeting-transcripts", "m1", 0.9), hit("meeting-transcripts", "m2", 0.8)]
        : [hit("30mpc", "a1", 0.7), hit("sales-books", "b1", 0.6), hit("30mpc", "a2", 0.5)];
    },
    searchKeyword: async () => [],
    getDocuments: async () => ({ rows: [], total: 0 }),
    collectionStats: async () => []
  } as unknown as MemoryStore;

  const registry = new EmbedderRegistry();
  registry.forCollection = (c) => (c.dimension === 384 ? local : openAi);
  return { service: new SearchService(store, registry), local, openAi, semanticCalls };
}

const base = { limit: 10, document_max_chars: 1500 };

test("collections with different embedding models are searched separately and interleaved by rank", async () => {
  const { service, local, openAi, semanticCalls } = setup();
  const out = await service.semanticSearch({ query: "q", ...base });

  assert.equal(semanticCalls.length, 2);
  const names = semanticCalls.map((c) => c.collections.join(",")).sort();
  assert.deepEqual(names, ["30mpc,sales-books", "meeting-transcripts"]);
  assert.equal(local.calls.length, 1);
  assert.equal(openAi.calls.length, 1);
  assert.equal(semanticCalls.find((c) => c.collections.includes("meeting-transcripts"))!.embedding.length, 1536);
  assert.equal(semanticCalls.find((c) => c.collections.includes("30mpc"))!.embedding.length, 384);

  assert.deepEqual(out.results.map((r) => r.id), ["a1", "m1", "b1", "m2", "a2"]);
  assert.equal("partial" in out, false);
});

test("limit applies across groups", async () => {
  const { service } = setup();
  const out = await service.semanticSearch({ query: "q", ...base, limit: 3 });
  assert.equal(out.results.length, 3);
});

test("one failing model yields partial results plus a clear error for that collection", async () => {
  const openAi = new FakeEmbedder("text-embedding-ada-002", 1536, new EmbeddingUnavailableError("OPENAI_API_KEY is not configured"));
  const { service } = setup({ openAi });
  const out = await service.semanticSearch({ query: "q", ...base });

  assert.equal(out.results.length, 3);
  assert.equal((out as { partial?: boolean }).partial, true);
  const errors = (out as { errors: { collections: string[]; message: string }[] }).errors;
  assert.deepEqual(errors[0].collections, ["meeting-transcripts"]);
  assert.match(errors[0].message, /OPENAI_API_KEY/);
});

test("when every group fails the call is an error naming each collection", async () => {
  const fail = new EmbeddingUnavailableError("model unavailable");
  const { service } = setup({ openAi: new FakeEmbedder("o", 1536, fail), local: new FakeEmbedder("l", 384, fail) });
  await assert.rejects(service.semanticSearch({ query: "q", ...base }), (e: unknown) => {
    assert.ok(e instanceof ToolError);
    assert.match(e.message, /meeting-transcripts: model unavailable/);
    assert.match(e.message, /30mpc, sales-books: model unavailable/);
    return true;
  });
});

test("unknown collections are named along with the available ones", async () => {
  const { service } = setup();
  await assert.rejects(service.semanticSearch({ query: "q", collections: ["nope"], ...base }), (e: unknown) => {
    assert.ok(e instanceof ToolError);
    assert.match(e.message, /Unknown collection\(s\): nope\. Available: 30mpc, sales-books, meeting-transcripts/);
    return true;
  });
});

test("document text is truncated on request and flagged", async () => {
  const { service } = setup();
  const out = await service.semanticSearch({ query: "q", collections: ["30mpc"], limit: 1, document_max_chars: 3 });
  assert.equal(out.results[0].document, "doc");
  assert.equal(out.results[0].document_truncated, true);
  assert.equal(out.results[0].document_length, "doc a1".length);
});

test("an invalid metadata filter is rejected before anything is embedded", async () => {
  const { service, local } = setup();
  await assert.rejects(service.semanticSearch({ query: "q", metadata_filter: { $bad: 1 }, ...base }));
  assert.equal(local.calls.length, 0);
});
