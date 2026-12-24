import { MetadataFilter, metadataFilterToPostgrest, validateMetadataFilter } from "./metadata-filter.js";
import { PostgrestClient } from "./postgrest.js";

export type CollectionInfo = {
  name: string;
  dimension: number;
  distance_metric: "cosine" | "l2" | "ip";
  embedding_provider: string | null;
  embedding_model: string | null;
};

export type CollectionStats = {
  name: string;
  dimension: number;
  distance_metric: string;
  embedding_model: string | null;
  chunks: number;
  last_updated: string | null;
};

export type ChunkWrite = {
  chroma_id: string;
  document: string;
  metadata: Record<string, string | number | boolean>;
  embedding: number[];
};

export type SearchHit = {
  collection: string;
  chroma_id: string;
  document: string | null;
  metadata: Record<string, unknown>;
  distance: number;
  similarity: number;
};

export type TextHit = {
  collection: string;
  chroma_id: string;
  document: string | null;
  metadata: Record<string, unknown>;
  rank: number;
};

export type StoredChunk = {
  collection: string;
  chroma_id: string;
  document: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
  updated_at: string;
};

export type SemanticSearchArgs = {
  embedding: number[];
  collections: string[];
  metadataFilter?: MetadataFilter;
  limit: number;
  distanceMetric?: "cosine" | "l2" | "ip";
  documentContains?: string;
  documentQuery?: string;
};

export type GetDocumentsArgs = {
  collections?: string[];
  ids?: string[];
  metadataFilter?: MetadataFilter;
  limit: number;
  offset: number;
};

const UPSERT_BATCH_SIZE = 25;

function vectorLiteral(embedding: number[]): string {
  return `[${embedding.join(",")}]`;
}

function quoteListItem(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** Everything this project does against the vector database, expressed as PostgREST calls. */
export class MemoryStore {
  constructor(private readonly client: PostgrestClient) {}

  async listCollections(): Promise<CollectionInfo[]> {
    const { data } = await this.client.request<CollectionInfo[]>("GET", "/memory_collections", {
      query: new URLSearchParams({
        select: "name,dimension,distance_metric,embedding_provider,embedding_model",
        order: "name.asc"
      })
    });
    return data;
  }

  async getCollection(name: string): Promise<CollectionInfo | undefined> {
    const { data } = await this.client.request<CollectionInfo[]>("GET", "/memory_collections", {
      query: new URLSearchParams({
        select: "name,dimension,distance_metric,embedding_provider,embedding_model",
        name: `eq.${name}`
      })
    });
    return data[0];
  }

  async collectionStats(): Promise<CollectionStats[]> {
    const { data } = await this.client.request<CollectionStats[]>("GET", "/memory_collection_stats", {
      query: new URLSearchParams({ select: "*", order: "name.asc" })
    });
    return data.map((row) => ({ ...row, chunks: Number(row.chunks) }));
  }

  /** Idempotent: re-writing the same (collection, chroma_id) replaces the row in place. */
  async upsertChunks(collection: string, dimension: 384 | 1536, chunks: ChunkWrite[]): Promise<void> {
    const column = dimension === 384 ? "embedding_384" : "embedding_1536";
    for (let i = 0; i < chunks.length; i += UPSERT_BATCH_SIZE) {
      const rows = chunks.slice(i, i + UPSERT_BATCH_SIZE).map((chunk) => {
        if (chunk.embedding.length !== dimension) {
          throw new Error(
            `Embedding for ${chunk.chroma_id} has ${chunk.embedding.length} dimensions; collection ${collection} expects ${dimension}`
          );
        }
        return {
          collection,
          chroma_id: chunk.chroma_id,
          document: chunk.document,
          metadata: chunk.metadata,
          [column]: vectorLiteral(chunk.embedding)
        };
      });
      await this.client.request("POST", "/memory_chunks", {
        query: new URLSearchParams({ on_conflict: "collection,chroma_id" }),
        body: rows,
        prefer: ["resolution=merge-duplicates", "return=minimal"]
      });
    }
  }

  /**
   * ids of every stored chunk that belongs to one episode: matched by the `key` metadata
   * field (what the Chroma-era sync deleted by) or by the `<base>::chunk:<n>` id pattern.
   */
  async findEpisodeChunkIds(collection: string, episodeKey: string, idPrefix: string): Promise<string[]> {
    const ids = new Set<string>();
    const idPattern = new RegExp(`^${idPrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}::chunk:\\d+$`);

    const byKey = await this.selectChunkIds(collection, new URLSearchParams({ "metadata->>key": `eq.${episodeKey}` }));
    byKey.forEach((id) => ids.add(id));
    // `_` and `%` are LIKE wildcards in ids, so candidates are re-checked against the exact pattern.
    const byPrefix = await this.selectChunkIds(
      collection,
      new URLSearchParams({ chroma_id: `like.${idPrefix.replace(/[*]/g, "")}::chunk:*` })
    );
    byPrefix.filter((id) => idPattern.test(id)).forEach((id) => ids.add(id));
    return [...ids];
  }

  private async selectChunkIds(collection: string, extra: URLSearchParams): Promise<string[]> {
    const pageSize = 1000;
    const ids: string[] = [];
    for (let offset = 0; ; offset += pageSize) {
      const query = new URLSearchParams({
        select: "chroma_id",
        collection: `eq.${collection}`,
        order: "id.asc",
        limit: String(pageSize),
        offset: String(offset)
      });
      extra.forEach((value, key) => query.set(key, value));
      const { data } = await this.client.request<{ chroma_id: string }[]>("GET", "/memory_chunks", { query });
      ids.push(...data.map((row) => row.chroma_id));
      if (data.length < pageSize) return ids;
    }
  }

  async deleteChunks(collection: string, chromaIds: string[]): Promise<void> {
    for (let i = 0; i < chromaIds.length; i += 100) {
      const batch = chromaIds.slice(i, i + 100);
      await this.client.request("DELETE", "/memory_chunks", {
        query: new URLSearchParams({
          collection: `eq.${collection}`,
          chroma_id: `in.(${batch.map(quoteListItem).join(",")})`
        }),
        prefer: ["return=minimal"]
      });
    }
  }

  async searchSemantic(args: SemanticSearchArgs): Promise<SearchHit[]> {
    if (args.metadataFilter) validateMetadataFilter(args.metadataFilter);
    return this.client.rpc<SearchHit[]>("search_memory", {
      query_embedding: vectorLiteral(args.embedding),
      match_collections: args.collections,
      metadata_filter: args.metadataFilter ?? null,
      match_count: args.limit,
      distance_metric: args.distanceMetric ?? null,
      document_contains: args.documentContains ?? null,
      document_query: args.documentQuery ?? null
    });
  }

  async searchKeyword(args: {
    query: string;
    collections?: string[];
    metadataFilter?: MetadataFilter;
    limit: number;
  }): Promise<TextHit[]> {
    if (args.metadataFilter) validateMetadataFilter(args.metadataFilter);
    return this.client.rpc<TextHit[]>("search_memory_text", {
      document_query: args.query,
      match_collections: args.collections ?? null,
      metadata_filter: args.metadataFilter ?? null,
      match_count: args.limit
    });
  }

  async getDocuments(args: GetDocumentsArgs): Promise<{ rows: StoredChunk[]; total: number | undefined }> {
    const query = new URLSearchParams({
      select: "collection,chroma_id,document,metadata,created_at,updated_at",
      order: "id.asc",
      limit: String(args.limit),
      offset: String(args.offset)
    });
    if (args.collections?.length) {
      query.set("collection", `in.(${args.collections.map(quoteListItem).join(",")})`);
    }
    if (args.ids?.length) {
      query.set("chroma_id", `in.(${args.ids.map(quoteListItem).join(",")})`);
    }
    const and = metadataFilterToPostgrest(args.metadataFilter);
    if (and) query.set("and", and);

    const { data, total } = await this.client.request<StoredChunk[]>("GET", "/memory_chunks", {
      query,
      prefer: ["count=exact"]
    });
    return { rows: data, total };
  }
}
