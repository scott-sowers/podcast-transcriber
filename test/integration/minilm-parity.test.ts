import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { MiniLmEmbedder } from "../../src/embeddings/minilm.js";

const reference = JSON.parse(
  fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "minilm-reference.json"), "utf8")
) as { texts: string[]; out: number[][] };

test("local MiniLM vectors match the vectors the Chroma default embedding function produced", async (t) => {
  const embedder = new MiniLmEmbedder();
  try {
    await embedder.warm();
  } catch (error) {
    t.skip(`model unavailable (offline?): ${(error as Error).message}`);
    return;
  }

  const vectors = await embedder.embed(reference.texts);
  assert.equal(vectors.length, reference.texts.length);
  vectors.forEach((vector, i) => {
    assert.equal(vector.length, 384);
    const norm = Math.sqrt(vector.reduce((sum, x) => sum + x * x, 0));
    assert.ok(Math.abs(norm - 1) < 1e-4, "vectors are unit length");
    const maxDiff = Math.max(...vector.map((x, j) => Math.abs(x - reference.out[i][j])));
    assert.ok(maxDiff < 1e-4, `text ${i} differs from the Chroma-era embedding by ${maxDiff}`);
  });

  // Batching must not change results.
  const [single] = await embedder.embed([reference.texts[0]]);
  const maxDiff = Math.max(...single.map((x, j) => Math.abs(x - vectors[0][j])));
  assert.ok(maxDiff < 1e-4);
});
