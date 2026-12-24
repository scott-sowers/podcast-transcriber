import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MetadataFilterError,
  metadataFilterToPostgrest,
  validateMetadataFilter
} from "../../src/memory-db/metadata-filter.js";

test("empty filter translates to nothing", () => {
  assert.equal(metadataFilterToPostgrest({}), undefined);
  assert.equal(metadataFilterToPostgrest(undefined), undefined);
});

test("equality and operators translate to quoted containment filters", () => {
  assert.equal(
    metadataFilterToPostgrest({ podcast_slug: "30mpc" }),
    '(metadata.cs."{\\"podcast_slug\\":\\"30mpc\\"}")'
  );
  assert.equal(
    metadataFilterToPostgrest({ chunk_index: { $gte: 2 } }),
    "(metadata->chunk_index.gte.2)"
  );
  assert.equal(
    metadataFilterToPostgrest({ published_at: { $lt: "2024-05-01" } }),
    '(metadata->>published_at.lt."2024-05-01")'
  );
});

test("values with quotes, commas and parentheses stay inside one quoted token", () => {
  const out = metadataFilterToPostgrest({ title: 'He said "hi", (twice)' })!;
  assert.equal(out, '(metadata.cs."{\\"title\\":\\"He said \\\\\\"hi\\\\\\", (twice)\\"}")');
});

test("$and, $or, $in and $nin nest correctly", () => {
  const out = metadataFilterToPostgrest({
    $or: [{ a: 1 }, { $and: [{ b: { $in: ["x", "y"] } }, { c: { $nin: [true] } }] }]
  })!;
  assert.match(out, /^\(or\(metadata\.cs\./);
  assert.match(out, /and\(or\(metadata\.cs\.[^)]*,metadata\.cs\.[^)]*\),and\(metadata\.not\.cs\./);
});

test("malformed filters are rejected with actionable messages", () => {
  const bad: [unknown, RegExp][] = [
    [[], /JSON object/],
    [{ $nor: [] }, /unsupported top-level operator \$nor/],
    [{ $and: [] }, /non-empty array/],
    [{ k: { $regex: "x" } }, /unsupported operator \$regex/],
    [{ k: { $in: [] } }, /non-empty array/],
    [{ k: { $gt: true } }, /number or string/],
    [{ "bad key": { $gt: 1 } }, /letters, digits and underscores/],
    [{ k: null }, /string, number or boolean/],
    [{ k: [1] }, /string, number or boolean/]
  ];
  for (const [filter, pattern] of bad) {
    assert.throws(() => validateMetadataFilter(filter), (error: unknown) => {
      assert.ok(error instanceof MetadataFilterError);
      assert.match(error.message, pattern);
      return true;
    });
  }
});
