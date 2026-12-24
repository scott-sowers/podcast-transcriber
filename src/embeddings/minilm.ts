import { pipeline } from "@huggingface/transformers";
import { Embedder, EmbeddingUnavailableError } from "./types.js";

/**
 * all-MiniLM-L6-v2 exactly as the Chroma-era default embedding function ran it:
 * the Xenova ONNX export, fp32, mean pooling, L2-normalized (384 dimensions).
 * Vectors already stored in the database were produced this way, so query and
 * pipeline vectors stay comparable with them.
 */
export const MINILM_MODEL_ID = "Xenova/all-MiniLM-L6-v2";
export const MINILM_DIMENSION = 384;
const BATCH_SIZE = 8;

type Extractor = (
  texts: string[],
  options: { pooling: "mean"; normalize: boolean }
) => Promise<{ tolist(): number[][] }>;

export class MiniLmEmbedder implements Embedder {
  readonly id = "all-MiniLM-L6-v2";
  readonly dimension = MINILM_DIMENSION;
  private extractor?: Promise<Extractor>;

  /** Loads (and on first use downloads) the model. Safe to call early to avoid a slow first query. */
  warm(): Promise<void> {
    return this.load().then(() => undefined);
  }

  private load(): Promise<Extractor> {
    if (!this.extractor) {
      const createPipeline = pipeline as unknown as (
        task: string,
        model: string,
        options: { revision: string; dtype: string }
      ) => Promise<Extractor>;
      this.extractor = createPipeline("feature-extraction", MINILM_MODEL_ID, {
        revision: "main",
        dtype: "fp32"
      }).catch((error: unknown) => {
        this.extractor = undefined;
        const reason = error instanceof Error ? error.message : String(error);
        throw new EmbeddingUnavailableError(`Unable to load the local ${this.id} embedding model: ${reason}`);
      });
    }
    return this.extractor;
  }

  async embed(texts: string[]): Promise<number[][]> {
    const extractor = await this.load();
    const vectors: number[][] = [];
    for (let i = 0; i < texts.length; i += BATCH_SIZE) {
      const output = await extractor(texts.slice(i, i + BATCH_SIZE), { pooling: "mean", normalize: true });
      vectors.push(...output.tolist());
    }
    return vectors;
  }
}
