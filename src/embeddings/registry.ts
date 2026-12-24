import { CollectionInfo } from "../memory-db/store.js";
import { MiniLmEmbedder } from "./minilm.js";
import { OpenAiEmbedder } from "./openai.js";
import { Embedder, EmbeddingUnavailableError } from "./types.js";

const DEFAULT_OPENAI_MODEL = "text-embedding-ada-002";

export type EmbedderRegistryOptions = {
  openAiApiKey?: string;
  openAiBaseUrl?: string;
  fetchImpl?: typeof fetch;
  minilm?: MiniLmEmbedder;
};

/**
 * Chooses the embedder whose vector space a collection was built in, from the
 * collection's recorded `embedding_model` and `dimension`. Collections that resolve to
 * the same embedder id share query vectors and can be searched in one call.
 */
export class EmbedderRegistry {
  readonly minilm: MiniLmEmbedder;
  private readonly openAi = new Map<string, OpenAiEmbedder>();

  constructor(private readonly options: EmbedderRegistryOptions = {}) {
    this.minilm = options.minilm ?? new MiniLmEmbedder();
  }

  forCollection(collection: Pick<CollectionInfo, "name" | "dimension" | "embedding_model">): Embedder {
    const model = (collection.embedding_model ?? "").trim();
    const lower = model.toLowerCase();

    if (lower.includes("minilm") ||
      (collection.dimension === 384 && (lower === "" || lower === "default" || lower.includes("chroma")))) {
      this.assertDimension(collection, this.minilm.dimension, this.minilm.id);
      return this.minilm;
    }

    const openAiModel = /^text-embedding-[\w-]+$/.test(lower)
      ? lower
      : lower === "" || lower.includes("openai") || lower.includes("ada")
        ? DEFAULT_OPENAI_MODEL
        : undefined;
    if (openAiModel && collection.dimension === 1536) {
      let embedder = this.openAi.get(openAiModel);
      if (!embedder) {
        embedder = new OpenAiEmbedder({
          apiKey: this.options.openAiApiKey,
          model: openAiModel,
          dimension: 1536,
          baseUrl: this.options.openAiBaseUrl,
          fetchImpl: this.options.fetchImpl
        });
        this.openAi.set(openAiModel, embedder);
      }
      return embedder;
    }

    throw new EmbeddingUnavailableError(
      `Collection "${collection.name}" uses embedding model "${model || "unknown"}" (${collection.dimension} dimensions), ` +
        "which this server cannot embed queries for. Use keyword_search or get_documents for it."
    );
  }

  /** Whether semantic search over this collection can work right now (a rejected key is only discovered on use). */
  semanticStatus(collection: Pick<CollectionInfo, "name" | "dimension" | "embedding_model">): {
    available: boolean;
    embedder?: string;
    reason?: string;
  } {
    try {
      const embedder = this.forCollection(collection);
      if (embedder instanceof OpenAiEmbedder && !embedder.configured) {
        return {
          available: false,
          embedder: embedder.id,
          reason: "OPENAI_API_KEY is not configured on this server"
        };
      }
      return { available: true, embedder: embedder.id };
    } catch (error) {
      return { available: false, reason: error instanceof Error ? error.message : String(error) };
    }
  }

  private assertDimension(collection: Pick<CollectionInfo, "name" | "dimension">, expected: number, model: string): void {
    if (collection.dimension !== expected) {
      throw new EmbeddingUnavailableError(
        `Collection "${collection.name}" has ${collection.dimension} dimensions but is labelled ${model} (${expected}).`
      );
    }
  }
}
