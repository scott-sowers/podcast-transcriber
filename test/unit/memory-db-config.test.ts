import assert from "node:assert/strict";
import { test } from "node:test";
import { loadMemoryDbConfig } from "../../src/memory-db/config.js";

const KEY = "k".repeat(30);

test("normalizes the base URL", () => {
  for (const raw of ["https://db.example.com", "https://db.example.com/", "https://db.example.com/rest/v1", "https://db.example.com/rest/v1/"]) {
    assert.equal(loadMemoryDbConfig({ MEMORY_DB_URL: raw, MEMORY_DB_SERVICE_ROLE_KEY: KEY }).url, "https://db.example.com");
  }
});

test("requires https except for localhost", () => {
  assert.throws(() => loadMemoryDbConfig({ MEMORY_DB_URL: "http://db.example.com", MEMORY_DB_SERVICE_ROLE_KEY: KEY }), /https/);
  assert.equal(
    loadMemoryDbConfig({ MEMORY_DB_URL: "http://127.0.0.1:3000", MEMORY_DB_SERVICE_ROLE_KEY: KEY }).url,
    "http://127.0.0.1:3000"
  );
});

test("reports missing variables by name", () => {
  assert.throws(() => loadMemoryDbConfig({}), /MEMORY_DB_URL is required/);
  assert.throws(() => loadMemoryDbConfig({ MEMORY_DB_URL: "https://x.example.com" }), /MEMORY_DB_SERVICE_ROLE_KEY is required/);
});

test("does not accept the pipeline's variables as a fallback", () => {
  assert.throws(
    () => loadMemoryDbConfig({ SUPABASE_URL: "https://x.example.com", SUPABASE_SECRET_KEY: KEY }),
    /MEMORY_DB_URL is required/
  );
});
