import { Embedder } from "../../src/embeddings/types.js";
import { CollectionInfo, SearchHit } from "../../src/memory-db/store.js";

export function unitVector(dimension: number, hot: number): number[] {
  const v = new Array<number>(dimension).fill(0);
  v[hot % dimension] = 1;
  return v;
}

export class FakeEmbedder implements Embedder {
  calls: string[][] = [];
  constructor(
    readonly id: string,
    readonly dimension: number,
    private readonly fail?: Error
  ) {}
  async embed(texts: string[]): Promise<number[][]> {
    this.calls.push(texts);
    if (this.fail) throw this.fail;
    return texts.map((_, i) => unitVector(this.dimension, i));
  }
}

export const COLLECTIONS: CollectionInfo[] = [
  { name: "30mpc", dimension: 384, distance_metric: "l2", embedding_provider: "local", embedding_model: "all-MiniLM-L6-v2" },
  { name: "sales-books", dimension: 384, distance_metric: "cosine", embedding_provider: "local", embedding_model: "all-MiniLM-L6-v2" },
  { name: "meeting-transcripts", dimension: 1536, distance_metric: "cosine", embedding_provider: "openai", embedding_model: "text-embedding-ada-002" }
];

export function hit(collection: string, id: string, similarity: number): SearchHit {
  return { collection, chroma_id: id, document: `doc ${id}`, metadata: { k: id }, distance: 1 - similarity, similarity };
}
