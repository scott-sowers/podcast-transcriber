import { chunkTranscript } from "./chunking.js";
import { Embedder } from "./embeddings/types.js";
import { MemoryStore } from "./memory-db/store.js";
import { TranscriptDbRow } from "./types.js";

type MetadataValue = string | number | boolean;

export type VectorSyncDeps = {
  transcripts: {
    getTranscriptsPendingVectorSync(options: { limit: number; podcastSlug?: string }): Promise<TranscriptDbRow[]>;
    markVectorSynced(
      rowId: number,
      values: { chromaCollection: string; chromaDocumentId: string; contentHash: string }
    ): Promise<void>;
    markVectorSyncError(rowId: number, message: string): Promise<void>;
  };
  github: { getText(path: string): Promise<string | undefined> };
  memory: Pick<MemoryStore, "getCollection" | "upsertChunks" | "findEpisodeChunkIds" | "deleteChunks">;
  embedder: Embedder;
  log?: { info(message: string): void; error(message: string): void };
};

export type VectorSyncOptions = {
  collection: string;
  podcastSlug?: string;
  limit: number;
  maxBytes: number;
  dryRun: boolean;
};

export type VectorSyncResult = {
  pending: number;
  synced: number;
  failed: number;
  failures: { episodeKey: string; title: string; reason: string }[];
};

/** Chunk metadata: the exact keys the Chroma-era sync wrote, so old and new rows are interchangeable. */
export function metadataForRow(row: TranscriptDbRow): Record<string, MetadataValue> {
  return {
    source: "podcast-transcriber",
    key: row.key,
    episode_id: row.episode_id,
    title: row.title,
    podcast_slug: row.podcast_slug,
    source_feed: row.source_feed,
    transcript_path: row.transcript_path,
    audio_url: row.audio_url,
    published_at: row.published_at ?? "",
    transcribed_at: row.transcribed_at,
    content_hash: row.content_hash
  };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function assertCollectionAcceptsLocalEmbeddings(
  memory: VectorSyncDeps["memory"],
  embedder: Embedder,
  name: string
): Promise<void> {
  const collection = await memory.getCollection(name);
  if (!collection) {
    throw new Error(
      `Collection "${name}" does not exist in the vector database. Collections are provisioned out of band; refusing to create it.`
    );
  }
  const model = collection.embedding_model ?? "";
  if (collection.dimension !== embedder.dimension || (model !== "" && !/minilm/i.test(model))) {
    throw new Error(
      `Collection "${name}" is ${collection.dimension}-dimensional (${model || "unknown model"}); ` +
        `this sync writes ${embedder.dimension}-dimensional ${embedder.id} vectors. Refusing to mix embedding spaces.`
    );
  }
}

export async function runVectorSync(deps: VectorSyncDeps, options: VectorSyncOptions): Promise<VectorSyncResult> {
  const log = deps.log ?? { info: console.log, error: console.error };
  await assertCollectionAcceptsLocalEmbeddings(deps.memory, deps.embedder, options.collection);

  const pending = await deps.transcripts.getTranscriptsPendingVectorSync({
    limit: options.limit,
    podcastSlug: options.podcastSlug
  });
  log.info(`Pending vector sync: ${pending.length}`);

  const result: VectorSyncResult = { pending: pending.length, synced: 0, failed: 0, failures: [] };

  for (const row of pending) {
    log.info(`- ${row.title}`);
    const baseDocumentId = row.chroma_document_id || row.key;

    try {
      const markdown = await deps.github.getText(row.transcript_path);
      if (markdown === undefined) {
        throw new Error(`Transcript file missing or unreadable in GitHub: ${row.transcript_path}`);
      }
      if (markdown.trim() === "") {
        throw new Error(`Transcript file is empty in GitHub: ${row.transcript_path}`);
      }

      const chunks = chunkTranscript(markdown, options.maxBytes);
      const ids = chunks.map((_, index) => `${baseDocumentId}::chunk:${index + 1}`);

      if (options.dryRun) {
        log.info(`  [dry-run] would upsert ${chunks.length} chunk(s) for ${baseDocumentId} into ${options.collection}`);
        continue;
      }

      const metadata = metadataForRow(row);
      const embeddings = await deps.embedder.embed(chunks);
      await deps.memory.upsertChunks(
        options.collection,
        deps.embedder.dimension as 384,
        chunks.map((document, index) => ({
          chroma_id: ids[index],
          document,
          metadata: { ...metadata, chunk_index: index + 1, chunk_count: chunks.length, is_chunked: chunks.length > 1 },
          embedding: embeddings[index]
        }))
      );

      // Written after the upsert so a failure can never leave an episode with fewer chunks than before.
      const current = new Set(ids);
      const stale = (await deps.memory.findEpisodeChunkIds(options.collection, row.key, baseDocumentId)).filter(
        (id) => !current.has(id)
      );
      if (stale.length > 0) {
        await deps.memory.deleteChunks(options.collection, stale);
        log.info(`  removed ${stale.length} stale chunk(s)`);
      }

      await deps.transcripts.markVectorSynced(row.id, {
        chromaCollection: options.collection,
        chromaDocumentId: baseDocumentId,
        contentHash: row.content_hash
      });
      result.synced += 1;
      log.info(`  synced ${baseDocumentId} (${chunks.length} chunk(s))`);
    } catch (error: unknown) {
      const reason = describe(error);
      result.failed += 1;
      result.failures.push({ episodeKey: row.key, title: row.title, reason });
      log.error(`  failed: ${reason}`);
      if (!options.dryRun) {
        try {
          await deps.transcripts.markVectorSyncError(row.id, reason);
        } catch (markError: unknown) {
          log.error(`  could not record sync error: ${describe(markError)}`);
        }
      }
    }
  }

  log.info(`Sync complete. Synced: ${result.synced}, Failed: ${result.failed}`);
  return result;
}

/** A run that failed any episode must not look successful to the host. */
export function exitCodeFor(result: VectorSyncResult): number {
  return result.failed > 0 ? 1 : 0;
}
