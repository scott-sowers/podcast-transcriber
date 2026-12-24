import assert from "node:assert/strict";
import { test } from "node:test";
import { EmbedderRegistry } from "../../src/embeddings/registry.js";
import { EmbeddingUnavailableError } from "../../src/embeddings/types.js";

test("384-dimension MiniLM collections share the local embedder", () => {
  const r = new EmbedderRegistry();
  const a = r.forCollection({ name: "30mpc", dimension: 384, embedding_model: "all-MiniLM-L6-v2" });
  const b = r.forCollection({ name: "sales-books", dimension: 384, embedding_model: "sentence-transformers/all-MiniLM-L6-v2" });
  assert.equal(a, b);
  assert.equal(a.dimension, 384);
});

test("1536-dimension ada-002 collections use OpenAI with the recorded model", () => {
  const r = new EmbedderRegistry({ openAiApiKey: "sk-x" });
  assert.equal(r.forCollection({ name: "m", dimension: 1536, embedding_model: "text-embedding-ada-002" }).id, "text-embedding-ada-002");
  assert.equal(r.forCollection({ name: "m", dimension: 1536, embedding_model: "OpenAI text-embedding-ada-002" }).id, "text-embedding-ada-002");
  assert.equal(r.forCollection({ name: "m", dimension: 1536, embedding_model: null }).id, "text-embedding-ada-002");
});

test("unknown models are refused with a pointer to keyword search", () => {
  const r = new EmbedderRegistry();
  assert.throws(() => r.forCollection({ name: "x", dimension: 768, embedding_model: "bge-base" }), (e: unknown) => {
    assert.ok(e instanceof EmbeddingUnavailableError);
    assert.match(e.message, /keyword_search/);
    return true;
  });
  assert.throws(() => r.forCollection({ name: "y", dimension: 1536, embedding_model: "bge-large" }), EmbeddingUnavailableError);
});

test("semantic status reflects a missing OpenAI key without throwing", () => {
  const without = new EmbedderRegistry();
  const status = without.semanticStatus({ name: "meeting-transcripts", dimension: 1536, embedding_model: "text-embedding-ada-002" });
  assert.equal(status.available, false);
  assert.match(status.reason!, /OPENAI_API_KEY/);
  assert.equal(without.semanticStatus({ name: "30mpc", dimension: 384, embedding_model: "all-MiniLM-L6-v2" }).available, true);

  const withKey = new EmbedderRegistry({ openAiApiKey: "sk-x" });
  assert.equal(withKey.semanticStatus({ name: "m", dimension: 1536, embedding_model: "text-embedding-ada-002" }).available, true);
});
