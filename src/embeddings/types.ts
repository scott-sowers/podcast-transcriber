/** Embeds text with one specific model. Vectors from different embedders must never be mixed. */
export interface Embedder {
  /** Stable identifier of the model, used to group collections that share an embedding space. */
  readonly id: string;
  readonly dimension: number;
  embed(texts: string[]): Promise<number[][]>;
}

/** Raised for embedding failures that should be shown to the caller as-is (never contains secrets). */
export class EmbeddingUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmbeddingUnavailableError";
  }
}
