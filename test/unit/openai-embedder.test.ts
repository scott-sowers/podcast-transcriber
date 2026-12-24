import assert from "node:assert/strict";
import { test } from "node:test";
import { OpenAiEmbedder } from "../../src/embeddings/openai.js";
import { EmbeddingUnavailableError } from "../../src/embeddings/types.js";

const KEY = "sk-test-secret-key-1234567890";

function embedder(apiKey: string | undefined, handler: (init: RequestInit) => Response) {
  const calls: RequestInit[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    calls.push(init);
    return handler(init);
  }) as unknown as typeof fetch;
  return { calls, e: new OpenAiEmbedder({ apiKey, model: "text-embedding-ada-002", dimension: 4, fetchImpl, retryDelayMs: 1 }) };
}

test("embeds with the configured model and returns vectors in input order", async () => {
  const { e, calls } = embedder(KEY, () =>
    Response.json({ data: [{ index: 1, embedding: [0, 1, 0, 0] }, { index: 0, embedding: [1, 0, 0, 0] }] })
  );
  const out = await e.embed(["a", "b"]);
  assert.deepEqual(out, [[1, 0, 0, 0], [0, 1, 0, 0]]);
  const body = JSON.parse(calls[0].body as string);
  assert.equal(body.model, "text-embedding-ada-002");
  assert.equal((calls[0].headers as Record<string, string>).Authorization, `Bearer ${KEY}`);
});

test("a missing key gives a clear, secret-free error and makes no request", async () => {
  const { e, calls } = embedder(undefined, () => Response.json({}));
  await assert.rejects(e.embed(["q"]), (error: unknown) => {
    assert.ok(error instanceof EmbeddingUnavailableError);
    assert.match(error.message, /OPENAI_API_KEY is not configured/);
    assert.match(error.message, /Keyword search/);
    return true;
  });
  assert.equal(calls.length, 0);
});

test("a rejected key is reported without echoing OpenAI's response", async () => {
  const { e, calls } = embedder(KEY, () =>
    Response.json({ error: { message: `Incorrect API key provided: ${KEY.slice(0, 8)}***` } }, { status: 401 })
  );
  await assert.rejects(e.embed(["q"]), (error: unknown) => {
    assert.ok(error instanceof EmbeddingUnavailableError);
    assert.match(error.message, /rejected the configured OPENAI_API_KEY \(HTTP 401\)/);
    assert.ok(!error.message.includes(KEY.slice(0, 8)));
    return true;
  });
  assert.equal(calls.length, 1);
});

test("rate limits are retried, then reported", async () => {
  let n = 0;
  const { e, calls } = embedder(KEY, () => (++n < 3 ? new Response("{}", { status: 429 }) : Response.json({ data: [{ index: 0, embedding: [1, 0, 0, 0] }] })));
  assert.deepEqual(await e.embed(["q"]), [[1, 0, 0, 0]]);
  assert.equal(calls.length, 3);

  const failing = embedder(KEY, () => new Response("{}", { status: 503 }));
  await assert.rejects(failing.e.embed(["q"]), /after 3 attempts/);
});

test("a response with the wrong dimension is refused", async () => {
  const { e } = embedder(KEY, () => Response.json({ data: [{ index: 0, embedding: [1, 2] }] }));
  await assert.rejects(e.embed(["q"]), /do not match/);
});
