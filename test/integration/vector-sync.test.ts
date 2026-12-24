import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { MiniLmEmbedder } from "../../src/embeddings/minilm.js";
import { PostgrestClient } from "../../src/memory-db/postgrest.js";
import { MemoryStore } from "../../src/memory-db/store.js";
import { FakeGithub, startFakeGithub } from "../helpers/fake-github.js";
import { Stack, startStack, stackUnavailableReason } from "../helpers/stack.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const skip = stackUnavailableReason();

let stack: Stack;
let github: FakeGithub;
let store: MemoryStore;

const unitVectorSql = (hot: number) =>
  `'[${Array.from({ length: 384 }, (_, i) => (i === hot ? 1 : 0)).join(",")}]'::extensions.vector`;

const TOPICS: Record<number, string> = {
  630: "baking sourdough bread with wild yeast starter",
  633: "negotiating enterprise software pricing with procurement",
  634: "volcanic eruptions and tectonic plates",
  635: "training neural networks on graphics processors",
  636: "marathon running nutrition and hydration",
  637: "medieval castle architecture and siege warfare"
};

function transcript(n: number, paragraphs: number): string {
  const topic = TOPICS[n];
  return `# Episode ${n}\n\n## Transcript\n\n` +
    Array.from({ length: paragraphs }, (_, i) => `Speaker ${i}: today we discuss ${topic}. ${`More about ${topic}, part ${i}. `.repeat(20)}`).join("\n\n") +
    "\n";
}

function seedEpisode(id: string, opts: { synced: boolean; hash?: string; syncedHash?: string; transcribedAt: string }) {
  stack.sql(
    stack.pipeline,
    `insert into podcast_transcripts (key, episode_id, title, audio_url, podcast_slug, source_feed, transcript_path, published_at, transcribed_at, content_hash,
       chroma_collection, chroma_document_id, chroma_synced_at, chroma_last_content_hash)
     values ('30mpc::${id}', '${id}', 'Title ${id}', 'https://audio.example/${id}.mp3', '30mpc', 'https://feeds.example/30mpc',
       'transcripts/30mpc/${id}.md', '2025-01-01T00:00:00Z', '${opts.transcribedAt}', '${opts.hash ?? "h-" + id}',
       ${opts.synced ? "'30mpc'" : "null"}, ${opts.synced ? `'30mpc::${id}'` : "null"},
       ${opts.synced ? "now()" : "null"}, ${opts.synced ? `'${opts.syncedHash ?? opts.hash ?? "h-" + id}'` : "null"})`
  );
}

function seedLegacyChunks(id: string, count: number, document = "LEGACY") {
  for (let n = 1; n <= count; n += 1) {
    stack.sql(
      stack.memory,
      `insert into memory_chunks (collection, chroma_id, document, metadata, embedding_384)
       values ('30mpc', '30mpc::${id}::chunk:${n}', '${document} ${id} ${n}',
         '{"source":"podcast-transcriber","key":"30mpc::${id}","chunk_index":${n},"chunk_count":${count}}', ${unitVectorSql(n)})`
    );
  }
}

function runSync(env: Record<string, string> = {}, args: string[] = ["--collection", "30mpc", "--podcast", "30mpc"]) {
  return new Promise<{ code: number | null; output: string }>((resolve) => {
    const child = spawn(process.execPath, ["--import", "tsx", "src/vector-sync-cli.ts", ...args], {
      cwd: repoRoot,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        DEEPGRAM_API_KEY: "unused",
        GITHUB_TOKEN: "unused",
        GITHUB_OWNER: "owner",
        GITHUB_REPO: "repo",
        GITHUB_BRANCH: "main",
        GITHUB_API_URL: github.url,
        TRANSCRIPT_BASE_PATH: "transcripts",
        SUPABASE_URL: stack.pipeline.url,
        SUPABASE_SECRET_KEY: stack.pipeline.serviceRoleKey,
        MEMORY_DB_URL: stack.memory.url,
        MEMORY_DB_SERVICE_ROLE_KEY: stack.memory.serviceRoleKey,
        ...env
      }
    });
    let output = "";
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (output += d));
    child.on("exit", (code) => resolve({ code, output }));
  });
}

const q = (sql: string) => stack.sql(stack.memory, sql).trim();
const pipelineQ = (sql: string) => stack.sql(stack.pipeline, sql).trim();

before(async () => {
  if (skip) return;
  stack = await startStack();
  github = await startFakeGithub("owner", "repo");
  store = new MemoryStore(new PostgrestClient({ url: stack.memory.url, serviceRoleKey: stack.memory.serviceRoleKey }));

  stack.sql(
    stack.memory,
    `insert into memory_collections (name, dimension, distance_metric, embedding_model) values
       ('30mpc', 384, 'l2', 'all-MiniLM-L6-v2'),
       ('sales-books', 384, 'cosine', 'all-MiniLM-L6-v2'),
       ('meeting-transcripts', 1536, 'cosine', 'text-embedding-ada-002')`
  );

  // Already synced and unchanged: must not be touched.
  seedEpisode("ep630", { synced: true, transcribedAt: "2025-01-01T00:00:00Z" });
  seedLegacyChunks("ep630", 3);
  // Synced earlier, transcript since changed and now shorter: stale chunks must go.
  seedEpisode("ep631", { synced: true, hash: "new-hash", syncedHash: "old-hash", transcribedAt: "2025-01-02T00:00:00Z" });
  seedLegacyChunks("ep631", 4);
  // `_` is a LIKE wildcard: ep6_2 must not clobber its lookalike ep6X2.
  seedEpisode("ep6_2", { synced: true, hash: "new-hash", syncedHash: "old-hash", transcribedAt: "2025-01-02T12:00:00Z" });
  seedLegacyChunks("ep6_2", 2, "OWN");
  seedLegacyChunks("ep6X2", 2, "LOOKALIKE");
  // Transcribed but never synced.
  for (const [i, n] of [633, 634, 635, 636, 637].entries()) {
    seedEpisode(`ep${n}`, { synced: false, transcribedAt: `2025-02-0${i + 1}T00:00:00Z` });
  }

  github.files.set("transcripts/30mpc/ep630.md", transcript(630, 5));
  github.files.set("transcripts/30mpc/ep631.md", "# Episode 631\n\nshort now\n");
  github.files.set("transcripts/30mpc/ep6_2.md", "# Episode 6_2\n\nshort\n");
  github.files.set("transcripts/30mpc/ep633.md", transcript(633, 60));
  github.files.set("transcripts/30mpc/ep634.md", transcript(634, 3));
  github.files.set("transcripts/30mpc/ep635.md", transcript(635, 3));
  github.files.set("transcripts/30mpc/ep636.md", transcript(636, 3));
  // ep637 is deliberately absent from GitHub for the first run.
});

after(async () => {
  await github?.close();
  await stack?.stop();
});

test("first run: unsynced episodes are picked up, one failure makes the exit code nonzero", { skip }, async () => {
  const legacyBefore = q(`select updated_at from memory_chunks where chroma_id = '30mpc::ep630::chunk:1'`);

  const { code, output } = await runSync();
  assert.equal(code, 1, output);
  assert.match(output, /Pending vector sync: 7/);
  assert.match(output, /30mpc::ep637: Transcript file missing or unreadable/);

  // 633-636 synced; 637 not, with its error recorded.
  for (const n of [633, 634, 635, 636]) {
    assert.equal(pipelineQ(`select chroma_synced_at is not null from podcast_transcripts where episode_id='ep${n}'`), "t", `ep${n}`);
    assert.equal(pipelineQ(`select chroma_last_content_hash from podcast_transcripts where episode_id='ep${n}'`), `h-ep${n}`);
  }
  assert.equal(pipelineQ(`select chroma_synced_at is null from podcast_transcripts where episode_id='ep637'`), "t");
  assert.match(pipelineQ(`select chroma_sync_error from podcast_transcripts where episode_id='ep637'`), /missing or unreadable/);

  // Chunk ids, count and metadata of the multi-chunk episode.
  const ids = q(`select string_agg(chroma_id, ',' order by (metadata->>'chunk_index')::int) from memory_chunks where metadata->>'key' = '30mpc::ep633'`);
  const chunkCount = Number(q(`select count(*) from memory_chunks where collection='30mpc' and metadata->>'key'='30mpc::ep633'`));
  assert.ok(chunkCount >= 3, `expected several chunks, got ${chunkCount}`);
  assert.equal(ids, Array.from({ length: chunkCount }, (_, i) => `30mpc::ep633::chunk:${i + 1}`).join(","));
  assert.equal(q(`select count(*) from memory_chunks where metadata->>'key'='30mpc::ep633' and embedding_384 is not null and embedding_1536 is null`), String(chunkCount));
  const meta = JSON.parse(q(`select metadata from memory_chunks where chroma_id='30mpc::ep633::chunk:2'`));
  assert.deepEqual(Object.keys(meta).sort(), [
    "audio_url", "chunk_count", "chunk_index", "content_hash", "episode_id", "is_chunked", "key",
    "podcast_slug", "published_at", "source", "source_feed", "title", "transcribed_at", "transcript_path"
  ]);
  assert.equal(meta.chunk_index, 2);
  assert.equal(meta.chunk_count, chunkCount);
  assert.equal(meta.is_chunked, true);
  assert.equal(meta.source, "podcast-transcriber");
  assert.equal(meta.published_at, "2025-01-01T00:00:00+00:00");

  // Already-synced, unchanged episode: never fetched, never rewritten.
  assert.ok(!github.requestedPaths.includes("transcripts/30mpc/ep630.md"));
  assert.equal(q(`select updated_at from memory_chunks where chroma_id = '30mpc::ep630::chunk:1'`), legacyBefore);
  assert.equal(q(`select count(*) from memory_chunks where metadata->>'key'='30mpc::ep630'`), "3");

  // Shrunk episode: stale chunks 2-4 gone, chunk 1 replaced.
  assert.equal(q(`select string_agg(chroma_id, ',' order by chroma_id) from memory_chunks where metadata->>'key'='30mpc::ep631' or chroma_id like '30mpc::ep631::%'`), "30mpc::ep631::chunk:1");
  assert.match(q(`select document from memory_chunks where chroma_id='30mpc::ep631::chunk:1'`), /short now/);

  // `_` wildcard lookalike untouched; the episode itself shrank to one chunk.
  assert.equal(q(`select count(*) from memory_chunks where chroma_id like '30mpc::ep6X2::%' and document like 'LOOKALIKE%'`), "2");
  assert.equal(q(`select string_agg(chroma_id, ',') from memory_chunks where chroma_id like '30mpc::ep6\\_2::%'`), "30mpc::ep6_2::chunk:1");
});

test("second run: the failed episode is retried and only it is processed", { skip }, async () => {
  github.files.set("transcripts/30mpc/ep637.md", transcript(637, 2));
  github.requestedPaths.length = 0;

  const { code, output } = await runSync();
  assert.equal(code, 0, output);
  assert.match(output, /Pending vector sync: 1\b/);
  assert.deepEqual(github.requestedPaths, ["transcripts/30mpc/ep637.md"]);
  assert.equal(pipelineQ(`select chroma_sync_error is null from podcast_transcripts where episode_id='ep637'`), "t");

  // And now nothing is pending.
  github.requestedPaths.length = 0;
  const idle = await runSync();
  assert.equal(idle.code, 0, idle.output);
  assert.match(idle.output, /Pending vector sync: 0/);
  assert.equal(github.requestedPaths.length, 0);
});

test("re-syncing an episode is idempotent: same ids, no duplicates, identical vectors", { skip }, async () => {
  const snapshot = () =>
    q(`select md5(string_agg(chroma_id || '|' || document || '|' || embedding_384::text || '|' || metadata::text, ';' order by chroma_id)), count(*)
       from memory_chunks where metadata->>'key' = '30mpc::ep633'`);
  const total = () => q(`select count(*) from memory_chunks`);
  const snapshotBefore = snapshot();
  const totalBefore = total();

  pipelineQ(`update podcast_transcripts set chroma_synced_at = null, chroma_last_content_hash = null where episode_id = 'ep633'`);
  const { code, output } = await runSync();
  assert.equal(code, 0, output);
  assert.match(output, /Pending vector sync: 1\b/);
  assert.equal(snapshot(), snapshotBefore);
  assert.equal(total(), totalBefore);
});

test("a changed transcript hash triggers a re-sync", { skip }, async () => {
  pipelineQ(`update podcast_transcripts set content_hash = 'changed' where episode_id = 'ep634'`);
  const { code, output } = await runSync();
  assert.equal(code, 0, output);
  assert.match(output, /Pending vector sync: 1\b/);
  assert.equal(pipelineQ(`select chroma_last_content_hash from podcast_transcripts where episode_id='ep634'`), "changed");
});

test("synced chunks are searchable through search_memory with the same model", { skip }, async () => {
  const embedder = new MiniLmEmbedder();
  const query = transcript(635, 3).split("\n\n").slice(0, 3).join("\n\n");
  const [embedding] = await embedder.embed([query]);
  const hits = await store.searchSemantic({ embedding, collections: ["30mpc"], limit: 3 });
  assert.equal(hits[0].collection, "30mpc");
  assert.match(hits[0].chroma_id, /^30mpc::ep635::chunk:1$/);
});

test("failures against the vector database exit nonzero and leave sync state untouched", { skip }, async () => {
  pipelineQ(`update podcast_transcripts set chroma_synced_at = null, chroma_last_content_hash = null where episode_id = 'ep636'`);

  const bad = await runSync({ MEMORY_DB_SERVICE_ROLE_KEY: "wrong-key" });
  assert.equal(bad.code, 1, bad.output);
  assert.ok(!bad.output.includes("wrong-key"));
  assert.equal(pipelineQ(`select chroma_synced_at is null from podcast_transcripts where episode_id='ep636'`), "t");

  const missing = await runSync({}, ["--collection", "no-such-collection", "--podcast", "30mpc"]);
  assert.equal(missing.code, 1);
  assert.match(missing.output, /does not exist/);

  const incompatible = await runSync({}, ["--collection", "meeting-transcripts", "--podcast", "30mpc"]);
  assert.equal(incompatible.code, 1);
  assert.match(incompatible.output, /Refusing to mix embedding spaces/);

  const unconfigured = await runSync({ MEMORY_DB_URL: "" });
  assert.equal(unconfigured.code, 1);
  assert.match(unconfigured.output, /MEMORY_DB_URL/);

  const recovered = await runSync();
  assert.equal(recovered.code, 0, recovered.output);
});

test("--dry-run changes nothing", { skip }, async () => {
  pipelineQ(`update podcast_transcripts set chroma_synced_at = null, chroma_last_content_hash = null where episode_id = 'ep636'`);
  const rowsBefore = q(`select count(*) from memory_chunks`);
  const { code, output } = await runSync({}, ["--collection", "30mpc", "--podcast", "30mpc", "--dry-run"]);
  assert.equal(code, 0, output);
  assert.match(output, /\[dry-run\]/);
  assert.equal(q(`select count(*) from memory_chunks`), rowsBefore);
  assert.equal(pipelineQ(`select chroma_synced_at is null from podcast_transcripts where episode_id='ep636'`), "t");
  await runSync();
});

test("the legacy sync:chroma alias still runs the same command", { skip }, async () => {
  const { code, output } = await new Promise<{ code: number | null; output: string }>((resolve) => {
    const child = spawn("pnpm", ["run", "sync:chroma", "--", "--collection", "30mpc", "--podcast", "30mpc"], {
      cwd: repoRoot,
      env: {
        ...process.env,
        DEEPGRAM_API_KEY: "unused", GITHUB_TOKEN: "unused", GITHUB_OWNER: "owner", GITHUB_REPO: "repo", GITHUB_BRANCH: "main",
        GITHUB_API_URL: github.url, SUPABASE_URL: stack.pipeline.url, SUPABASE_SECRET_KEY: stack.pipeline.serviceRoleKey,
        MEMORY_DB_URL: stack.memory.url, MEMORY_DB_SERVICE_ROLE_KEY: stack.memory.serviceRoleKey
      }
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("exit", (c) => resolve({ code: c, output: out }));
  });
  assert.equal(code, 0, output);
  assert.match(output, /deprecated alias/);
  assert.match(output, /Pending vector sync: 0/);
});

test("the two databases never see each other's traffic, and every call carries both auth headers", { skip }, () => {
  assert.ok(stack.memory.requests.length > 0);
  for (const r of stack.memory.requests) {
    assert.ok(r.hadApikey && r.hadBearer, `${r.method} ${r.path} must send apikey and Authorization`);
    assert.ok(!r.path.includes("podcast_transcripts"), r.path);
  }
  for (const r of stack.pipeline.requests) {
    assert.ok(!r.path.includes("memory_"), r.path);
    assert.ok(!r.path.includes("/rpc/search"), r.path);
  }
  assert.ok(stack.pipeline.requests.some((r) => r.path.includes("podcast_transcripts")));
});
