import assert from "node:assert/strict";
import { test } from "node:test";
import { byteLength, chunkTranscript } from "../../src/chunking.js";

test("a short transcript is a single chunk", () => {
  assert.deepEqual(chunkTranscript("# Title\n\nbody", 12000), ["# Title\n\nbody"]);
});

test("chunks respect the byte limit and split on paragraph boundaries", () => {
  const paragraphs = Array.from({ length: 40 }, (_, i) => `Paragraph ${i} ${"word ".repeat(60)}`.trim());
  const markdown = paragraphs.join("\n\n");
  const chunks = chunkTranscript(markdown, 2000);

  assert.ok(chunks.length > 1);
  for (const chunk of chunks) assert.ok(byteLength(chunk) <= 2000);
  assert.equal(chunks.join("\n\n"), markdown);
});

test("a paragraph larger than the limit is split by size, multibyte-safe", () => {
  const paragraph = "héllo wörld ".repeat(500);
  const chunks = chunkTranscript(paragraph, 1000);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) assert.ok(byteLength(chunk) <= 1000);
  assert.equal(chunks.join(""), paragraph);
});

test("chunking is deterministic, so chunk ids are stable across runs", () => {
  const markdown = Array.from({ length: 30 }, (_, i) => `Line ${i} ${"x".repeat(300)}`).join("\n\n");
  assert.deepEqual(chunkTranscript(markdown, 3000), chunkTranscript(markdown, 3000));
});
