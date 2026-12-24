import { Embedder, EmbeddingUnavailableError } from "./types.js";

export type OpenAiEmbedderOptions = {
  apiKey: string | undefined;
  model: string;
  dimension: number;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxAttempts?: number;
  retryDelayMs?: number;
};

/**
 * OpenAI embeddings over plain HTTPS. Error messages never include the API key or the
 * provider's response body (OpenAI echoes a fragment of rejected keys), only a classification.
 */
export class OpenAiEmbedder implements Embedder {
  readonly id: string;
  readonly dimension: number;
  private readonly options: OpenAiEmbedderOptions;

  constructor(options: OpenAiEmbedderOptions) {
    this.options = options;
    this.id = options.model;
    this.dimension = options.dimension;
  }

  get configured(): boolean {
    return Boolean(this.options.apiKey);
  }

  async embed(texts: string[]): Promise<number[][]> {
    const { apiKey, model } = this.options;
    if (!apiKey) {
      throw new EmbeddingUnavailableError(
        `Semantic search with ${model} embeddings is unavailable: OPENAI_API_KEY is not configured on this server. ` +
          "Keyword search and collections that use local embeddings still work."
      );
    }

    const fetchImpl = this.options.fetchImpl ?? fetch;
    const url = `${(this.options.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "")}/embeddings`;
    const attempts = this.options.maxAttempts ?? 3;
    let failure = "the request failed";

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      if (attempt > 1) {
        await new Promise((r) => setTimeout(r, (this.options.retryDelayMs ?? 500) * 2 ** (attempt - 2)));
      }
      let response: Response;
      try {
        response = await fetchImpl(url, {
          method: "POST",
          headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({ model, input: texts }),
          signal: AbortSignal.timeout(this.options.timeoutMs ?? 20_000)
        });
      } catch {
        failure = "could not reach the OpenAI API";
        continue;
      }

      if (response.status === 401 || response.status === 403) {
        throw new EmbeddingUnavailableError(
          `Semantic search with ${model} embeddings is unavailable: OpenAI rejected the configured OPENAI_API_KEY ` +
            `(HTTP ${response.status}). Keyword search and collections that use local embeddings still work.`
        );
      }
      if (response.status === 429 || response.status >= 500) {
        failure = `OpenAI returned HTTP ${response.status}`;
        continue;
      }
      if (!response.ok) {
        throw new EmbeddingUnavailableError(`OpenAI embeddings request failed (HTTP ${response.status}).`);
      }

      const body = (await response.json()) as { data?: { index: number; embedding: number[] }[] };
      const vectors = (body.data ?? []).slice().sort((a, b) => a.index - b.index).map((d) => d.embedding);
      if (vectors.length !== texts.length || vectors.some((v) => v.length !== this.dimension)) {
        throw new EmbeddingUnavailableError(
          `OpenAI returned embeddings that do not match ${model} (${this.dimension} dimensions expected).`
        );
      }
      return vectors;
    }
    throw new EmbeddingUnavailableError(`OpenAI embeddings request failed after ${attempts} attempts: ${failure}.`);
  }
}
