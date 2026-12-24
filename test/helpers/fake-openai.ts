import { createHash } from "node:crypto";
import http from "node:http";
import { AddressInfo } from "node:net";

export type FakeOpenAi = {
  url: string;
  requests: { model: unknown; authorized: boolean; inputs: number }[];
  close(): Promise<void>;
};

/** Deterministic bag-of-words embedding: texts sharing words get similar unit vectors (1536 dims). */
export function fakeAdaVector(text: string): number[] {
  const v = new Array<number>(1536).fill(0);
  for (const word of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    const h = createHash("sha256").update(word).digest();
    v[h.readUInt16BE(0) % 1536] += 1;
    v[h.readUInt16BE(2) % 1536] += 0.5;
  }
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  return v.map((x) => x / norm);
}

/** Stand-in for api.openai.com/v1/embeddings. Pass `acceptedKey: undefined` to reject every key. */
export async function startFakeOpenAi(acceptedKey: string | undefined): Promise<FakeOpenAi> {
  const requests: FakeOpenAi["requests"] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model: unknown; input: string[] };
      const authorized = acceptedKey !== undefined && req.headers.authorization === `Bearer ${acceptedKey}`;
      requests.push({ model: body.model, authorized, inputs: body.input.length });
      if (req.url !== "/v1/embeddings" || !authorized) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Incorrect API key provided: sk-xxxx***" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: body.input.map((text, index) => ({ index, embedding: fakeAdaVector(text) })) }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  };
}
