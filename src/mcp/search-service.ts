import { EmbedderRegistry } from "../embeddings/registry.js";
import { Embedder, EmbeddingUnavailableError } from "../embeddings/types.js";
import { MetadataFilter, MetadataFilterError, validateMetadataFilter } from "../memory-db/metadata-filter.js";
import { PostgrestError } from "../memory-db/postgrest.js";
import { CollectionInfo, MemoryStore } from "../memory-db/store.js";

/** An error whose message is safe and useful to show to the assistant calling the tool. */
export class ToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolError";
  }
}

export type DocumentView = {
  collection: string;
  id: string;
  document: string;
  document_length: number;
  document_truncated: boolean;
  metadata: Record<string, unknown>;
};

type CommonSearch = {
  collections?: string[];
  metadata_filter?: MetadataFilter;
  limit: number;
  document_max_chars: number;
};

export type SemanticSearchInput = CommonSearch & {
  query: string;
  document_contains?: string;
  document_query?: string;
};

export type KeywordSearchInput = CommonSearch & { query: string };

export type GetDocumentsInput = {
  collections?: string[];
  ids?: string[];
  metadata_filter?: MetadataFilter;
  limit: number;
  offset: number;
  document_max_chars?: number;
};

const COLLECTION_CACHE_MS = 30_000;

/** Turns any failure into a message safe for the caller; unknown failures stay generic. */
export function toToolError(error: unknown): ToolError {
  if (error instanceof ToolError) return error;
  if (error instanceof MetadataFilterError) return new ToolError(`Invalid metadata_filter: ${error.message}`);
  if (error instanceof EmbeddingUnavailableError) return new ToolError(error.message);
  if (error instanceof PostgrestError) return new ToolError(error.message);
  return new ToolError("Unexpected server error");
}

function view(
  collection: string,
  id: string,
  document: string | null,
  metadata: Record<string, unknown>,
  maxChars: number | undefined
): DocumentView {
  const text = document ?? "";
  const truncated = maxChars !== undefined && maxChars > 0 && text.length > maxChars;
  return {
    collection,
    id,
    document: truncated ? text.slice(0, maxChars) : text,
    document_length: text.length,
    document_truncated: truncated,
    metadata
  };
}

export class SearchService {
  private cache?: { at: number; collections: CollectionInfo[] };

  constructor(
    private readonly store: MemoryStore,
    private readonly embedders: EmbedderRegistry,
    private readonly now: () => number = Date.now
  ) {}

  private async collections(forceRefresh = false): Promise<CollectionInfo[]> {
    if (!forceRefresh && this.cache && this.now() - this.cache.at < COLLECTION_CACHE_MS) {
      return this.cache.collections;
    }
    const collections = await this.store.listCollections();
    this.cache = { at: this.now(), collections };
    return collections;
  }

  private async resolve(names: string[] | undefined): Promise<CollectionInfo[]> {
    let all = await this.collections();
    if (!names || names.length === 0) return all;

    const unique = [...new Set(names)];
    if (unique.some((name) => !all.some((c) => c.name === name))) {
      all = await this.collections(true);
    }
    const unknown = unique.filter((name) => !all.some((c) => c.name === name));
    if (unknown.length > 0) {
      throw new ToolError(
        `Unknown collection(s): ${unknown.join(", ")}. Available: ${all.map((c) => c.name).join(", ")}`
      );
    }
    return all.filter((c) => unique.includes(c.name));
  }

  private checkFilter(filter: MetadataFilter | undefined): void {
    if (filter !== undefined) validateMetadataFilter(filter);
  }

  async listCollections() {
    const stats = await this.store.collectionStats();
    return {
      collections: stats.map((row) => {
        const semantic = this.embedders.semanticStatus({
          name: row.name,
          dimension: row.dimension,
          embedding_model: row.embedding_model
        });
        return {
          name: row.name,
          chunks: row.chunks,
          dimension: row.dimension,
          distance_metric: row.distance_metric,
          embedding_model: row.embedding_model,
          last_updated: row.last_updated,
          semantic_search: semantic.available
            ? { available: true }
            : { available: false, reason: semantic.reason }
        };
      })
    };
  }

  async semanticSearch(input: SemanticSearchInput) {
    this.checkFilter(input.metadata_filter);
    const selected = await this.resolve(input.collections);

    const groups = new Map<string, { embedder: Embedder; collections: CollectionInfo[] }>();
    const errors: { collections: string[]; message: string }[] = [];
    for (const collection of selected) {
      try {
        const embedder = this.embedders.forCollection(collection);
        const group = groups.get(embedder.id) ?? { embedder, collections: [] };
        group.collections.push(collection);
        groups.set(embedder.id, group);
      } catch (error) {
        errors.push({ collections: [collection.name], message: toToolError(error).message });
      }
    }

    const settled = await Promise.all(
      [...groups.values()].map(async (group) => {
        const names = group.collections.map((c) => c.name);
        try {
          const [embedding] = await group.embedder.embed([input.query]);
          const hits = await this.store.searchSemantic({
            embedding,
            collections: names,
            metadataFilter: input.metadata_filter,
            limit: input.limit,
            documentContains: input.document_contains,
            documentQuery: input.document_query
          });
          return { group, names, hits };
        } catch (error) {
          errors.push({ collections: names, message: toToolError(error).message });
          return undefined;
        }
      })
    );
    const succeeded = settled.filter((s): s is NonNullable<typeof s> => s !== undefined);

    if (succeeded.length === 0) {
      throw new ToolError(errors.map((e) => `${e.collections.join(", ")}: ${e.message}`).join("\n"));
    }

    // Distances from different embedding models are not comparable, so groups are interleaved
    // rank by rank. Within one model, results are already ordered by the database.
    const results = [];
    const lists = succeeded.map((s) =>
      s.hits.map((hit) => ({
        ...view(hit.collection, hit.chroma_id, hit.document, hit.metadata, input.document_max_chars),
        distance: hit.distance,
        similarity: hit.similarity,
        embedding_model: s.group.embedder.id
      }))
    );
    for (let rank = 0; results.length < input.limit; rank += 1) {
      let added = false;
      for (const list of lists) {
        if (rank < list.length && results.length < input.limit) {
          results.push(list[rank]);
          added = true;
        }
      }
      if (!added) break;
    }

    return {
      results,
      searched: succeeded.map((s) => ({ embedding_model: s.group.embedder.id, collections: s.names })),
      ...(errors.length > 0 ? { partial: true, errors } : {})
    };
  }

  async keywordSearch(input: KeywordSearchInput) {
    this.checkFilter(input.metadata_filter);
    const selected = input.collections?.length ? await this.resolve(input.collections) : undefined;
    const hits = await this.store.searchKeyword({
      query: input.query,
      collections: selected?.map((c) => c.name),
      metadataFilter: input.metadata_filter,
      limit: input.limit
    });
    return {
      results: hits.map((hit) => ({
        ...view(hit.collection, hit.chroma_id, hit.document, hit.metadata, input.document_max_chars),
        rank: hit.rank
      }))
    };
  }

  async getDocuments(input: GetDocumentsInput) {
    this.checkFilter(input.metadata_filter);
    const selected = input.collections?.length ? await this.resolve(input.collections) : undefined;
    const { rows, total } = await this.store.getDocuments({
      collections: selected?.map((c) => c.name),
      ids: input.ids,
      metadataFilter: input.metadata_filter,
      limit: input.limit,
      offset: input.offset
    });
    const nextOffset = input.offset + rows.length;
    return {
      total,
      offset: input.offset,
      next_offset: total !== undefined && nextOffset < total ? nextOffset : null,
      documents: rows.map((row) => ({
        ...view(row.collection, row.chroma_id, row.document, row.metadata, input.document_max_chars),
        created_at: row.created_at,
        updated_at: row.updated_at
      }))
    };
  }
}
