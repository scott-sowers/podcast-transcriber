import assert from "node:assert/strict";
import { test } from "node:test";
import { exitCodeFor, metadataForRow, runVectorSync, VectorSyncDeps } from "../../src/vector-sync.js";
import { TranscriptDbRow } from "../../src/types.js";
import { ChunkWrite } from "../../src/memory-db/store.js";
import { FakeEmbedder } from "../helpers/fakes.js";

function row(n: number, overrides: Partial<TranscriptDbRow> = {}): TranscriptDbRow {
  return {
    id: n,
    key: `30mpc::ep${n}`,
    episode_id: `ep${n}`,
    title: `Episode ${n}`,
    audio_url: `https://audio.example/${n}.mp3`,
    podcast_slug: "30mpc",
    source_feed: "https://feeds.example/30mpc",
    transcript_path: `transcripts/30mpc/ep${n}.md`,
    published_at: "2025-01-02T00:00:00+00:00",
    episode_link: null,
    transcribed_at: "2025-01-03T00:00:00+00:00",
    content_hash: `hash${n}`,
    chroma_collection: null,
    chroma_document_id: null,
    chroma_synced_at: null,
    chroma_last_content_hash: null,
    chroma_sync_error: null,
    ...overrides
  };
}

function setup(rows: TranscriptDbRow[], files: Record<string, string | undefined>, overrides: { upsertFails?: string[]; existing?: Record<string, string[]> } = {}) {
  const written = new Map<string, ChunkWrite[]>();
  const deleted: string[] = [];
  const synced: number[] = [];
  const errors = new Map<number, string>();
  const logs: string[] = [];

  const deps: VectorSyncDeps = {
    transcripts: {
      getTranscriptsPendingVectorSync: async () => rows,
      markVectorSynced: async (id) => {
        synced.push(id);
      },
      markVectorSyncError: async (id, message) => {
        errors.set(id, message);
      }
    },
    github: { getText: async (path) => files[path] },
    memory: {
      getCollection: async () => ({ name: "30mpc", dimension: 384, distance_metric: "l2", embedding_provider: null, embedding_model: "all-MiniLM-L6-v2" }),
      upsertChunks: async (_collection, _dim, chunks) => {
        const key = chunks[0].chroma_id.split("::chunk:")[0];
        if (overrides.upsertFails?.includes(key)) throw new Error("database exploded");
        written.set(key, chunks);
      },
      findEpisodeChunkIds: async (_c, key) => overrides.existing?.[key] ?? [],
      deleteChunks: async (_c, ids) => {
        deleted.push(...ids);
      }
    },
    embedder: new FakeEmbedder("all-MiniLM-L6-v2", 384),
    log: { info: (m) => logs.push(m), error: (m) => logs.push(m) }
  };
  return { deps, written, deleted, synced, errors, logs };
}

const opts = { collection: "30mpc", limit: 100, maxBytes: 1000, dryRun: false };

test("writes ids and metadata in the Chroma-era format", async () => {
  const body = Array.from({ length: 12 }, (_, i) => `Paragraph ${i} ${"w ".repeat(150)}`).join("\n\n");
  const s = setup([row(1)], { "transcripts/30mpc/ep1.md": body });
  const result = await runVectorSync(s.deps, opts);

  assert.deepEqual([result.synced, result.failed], [1, 0]);
  const chunks = s.written.get("30mpc::ep1")!;
  assert.ok(chunks.length > 1);
  assert.deepEqual(chunks.map((c) => c.chroma_id), chunks.map((_, i) => `30mpc::ep1::chunk:${i + 1}`));
  assert.deepEqual(Object.keys(chunks[0].metadata).sort(), [
    "audio_url", "chunk_count", "chunk_index", "content_hash", "episode_id", "is_chunked", "key",
    "podcast_slug", "published_at", "source", "source_feed", "title", "transcribed_at", "transcript_path"
  ]);
  assert.equal(chunks[1].metadata.chunk_index, 2);
  assert.equal(chunks[1].metadata.chunk_count, chunks.length);
  assert.equal(chunks[1].metadata.is_chunked, true);
  assert.equal(chunks[0].metadata.source, "podcast-transcriber");
  assert.deepEqual(s.synced, [1]);
  assert.equal(exitCodeFor(result), 0);
});

test("a missing published_at is stored as an empty string, as before", () => {
  assert.equal(metadataForRow(row(1, { published_at: null })).published_at, "");
});

test("an existing chroma_document_id keeps being the id base", async () => {
  const s = setup([row(1, { chroma_document_id: "legacy-base" })], { "transcripts/30mpc/ep1.md": "hello" });
  await runVectorSync(s.deps, opts);
  assert.ok(s.written.has("legacy-base"));
});

test("stale chunks beyond the new count are deleted, current ones kept", async () => {
  const s = setup([row(1)], { "transcripts/30mpc/ep1.md": "short transcript" }, {
    existing: { "30mpc::ep1": ["30mpc::ep1::chunk:1", "30mpc::ep1::chunk:2", "30mpc::ep1::chunk:3"] }
  });
  await runVectorSync(s.deps, opts);
  assert.deepEqual(s.deleted.sort(), ["30mpc::ep1::chunk:2", "30mpc::ep1::chunk:3"]);
});

test("any failed episode means a nonzero exit, and other episodes still sync", async () => {
  const s = setup([row(1), row(2), row(3), row(4)], {
    "transcripts/30mpc/ep1.md": "ok one",
    "transcripts/30mpc/ep2.md": undefined,
    "transcripts/30mpc/ep3.md": "   \n",
    "transcripts/30mpc/ep4.md": "ok four"
  });
  const result = await runVectorSync(s.deps, opts);

  assert.deepEqual([result.pending, result.synced, result.failed], [4, 2, 2]);
  assert.equal(exitCodeFor(result), 1);
  assert.deepEqual(s.synced, [1, 4]);
  assert.match(s.errors.get(2)!, /missing or unreadable/);
  assert.match(s.errors.get(3)!, /empty/);
  assert.equal(s.written.has("30mpc::ep3"), false);
});

test("a database write failure fails the episode and does not mark it synced", async () => {
  const s = setup([row(1), row(2)], { "transcripts/30mpc/ep1.md": "a", "transcripts/30mpc/ep2.md": "b" }, { upsertFails: ["30mpc::ep1"] });
  const result = await runVectorSync(s.deps, opts);
  assert.equal(exitCodeFor(result), 1);
  assert.deepEqual(s.synced, [2]);
  assert.match(s.errors.get(1)!, /database exploded/);
});

test("failing to record the error does not abort the run", async () => {
  const s = setup([row(1), row(2)], { "transcripts/30mpc/ep1.md": undefined, "transcripts/30mpc/ep2.md": "b" });
  s.deps.transcripts.markVectorSyncError = async () => {
    throw new Error("hosted db down");
  };
  const result = await runVectorSync(s.deps, opts);
  assert.deepEqual([result.synced, result.failed], [1, 1]);
});

test("nothing pending is a successful no-op", async () => {
  const s = setup([], {});
  const result = await runVectorSync(s.deps, opts);
  assert.equal(exitCodeFor(result), 0);
  assert.equal(s.written.size, 0);
});

test("dry run reads but never embeds or writes", async () => {
  const s = setup([row(1)], { "transcripts/30mpc/ep1.md": "x" });
  const result = await runVectorSync(s.deps, { ...opts, dryRun: true });
  assert.equal(result.failed, 0);
  assert.equal(s.written.size, 0);
  assert.deepEqual(s.synced, []);
  assert.equal((s.deps.embedder as FakeEmbedder).calls.length, 0);
});

test("refuses a missing collection and a collection with a different embedding space", async () => {
  const s = setup([row(1)], { "transcripts/30mpc/ep1.md": "x" });
  s.deps.memory.getCollection = async () => undefined;
  await assert.rejects(runVectorSync(s.deps, opts), /does not exist/);

  s.deps.memory.getCollection = async () => ({ name: "meeting-transcripts", dimension: 1536, distance_metric: "cosine", embedding_provider: null, embedding_model: "text-embedding-ada-002" });
  await assert.rejects(runVectorSync(s.deps, opts), /Refusing to mix embedding spaces/);
  assert.equal(s.written.size, 0);
});
