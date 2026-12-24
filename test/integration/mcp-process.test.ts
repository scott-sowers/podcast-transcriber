import assert from "node:assert/strict";
import { ChildProcess, spawn } from "node:child_process";
import net from "node:net";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Stack, startStack, stackUnavailableReason } from "../helpers/stack.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const skip = stackUnavailableReason();
const TOKEN = "process-test-token-0123456789abcdef";

let stack: Stack;
const children: ChildProcess[] = [];

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });
}

function start(env: Record<string, string>) {
  const child = spawn(process.execPath, ["--import", "tsx", "src/mcp/main.ts"], {
    cwd: repoRoot,
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env }
  });
  children.push(child);
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  return { child, output: () => output, exited: new Promise<number | null>((resolve) => child.on("exit", resolve)) };
}

before(async () => {
  if (!skip) stack = await startStack();
});

after(async () => {
  for (const c of children) c.kill("SIGKILL");
  await stack?.stop();
});

test("the server refuses to start without MCP_AUTH_TOKEN (fails closed)", { skip }, async () => {
  const run = start({ PORT: String(await freePort()), MEMORY_DB_URL: stack.memory.url, MEMORY_DB_SERVICE_ROLE_KEY: stack.memory.serviceRoleKey });
  assert.equal(await run.exited, 1);
  assert.match(run.output(), /MCP_AUTH_TOKEN is not set/);

  const blank = start({ PORT: String(await freePort()), MCP_AUTH_TOKEN: "  ", MEMORY_DB_URL: stack.memory.url, MEMORY_DB_SERVICE_ROLE_KEY: stack.memory.serviceRoleKey });
  assert.equal(await blank.exited, 1);
});

test("the server refuses to start without vector database settings", { skip }, async () => {
  const run = start({ PORT: String(await freePort()), MCP_AUTH_TOKEN: TOKEN });
  assert.equal(await run.exited, 1);
  assert.match(run.output(), /MEMORY_DB_URL is required/);
});

test("the started process serves /healthz openly and /mcp only to the right token", { skip }, async () => {
  const port = await freePort();
  const run = start({ PORT: String(port), MCP_AUTH_TOKEN: TOKEN, MEMORY_DB_URL: stack.memory.url, MEMORY_DB_SERVICE_ROLE_KEY: stack.memory.serviceRoleKey });

  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (await fetch(`${base}/healthz`).then((r) => r.ok, () => false)) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.equal(await (await fetch(`${base}/healthz`)).text(), "ok");

  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  assert.equal((await fetch(`${base}/mcp`, { method: "POST", headers, body })).status, 404);
  assert.equal((await fetch(`${base}/.well-known/oauth-authorization-server`)).status, 404);
  const ok = await fetch(`${base}/mcp?token=${TOKEN}`, { method: "POST", headers, body });
  assert.equal(ok.status, 200);
  assert.match(await ok.text(), /semantic_search/);

  assert.ok(!run.output().includes(TOKEN), "token must not appear in process output");
  assert.ok(!run.output().includes("token="), "query string must not appear in process output");
  assert.ok(!run.output().includes(stack.memory.serviceRoleKey));
});
