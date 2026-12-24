import { ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.resolve(here, "..", "fixtures");

export type RecordedRequest = { method: string; path: string; hadApikey: boolean; hadBearer: boolean };

export type RestService = {
  /** Base URL clients use, exactly like a deployed `<url>` (PostgREST lives under `/rest/v1`). */
  url: string;
  serviceRoleKey: string;
  database: string;
  requests: RecordedRequest[];
};

export type Stack = {
  memory: RestService;
  pipeline: RestService;
  /** Run SQL as the superuser against one of the two databases. */
  sql(service: RestService, statement: string): string;
  stop(): Promise<void>;
};

function findPostgresBinDir(): string | undefined {
  const candidates: string[] = [];
  if (process.env.PG_BIN_DIR) candidates.push(process.env.PG_BIN_DIR);
  try {
    for (const version of fs.readdirSync("/usr/lib/postgresql").sort().reverse()) {
      candidates.push(`/usr/lib/postgresql/${version}/bin`);
    }
  } catch {
    // not installed in the default location
  }
  return candidates.find((dir) => fs.existsSync(path.join(dir, "initdb")));
}

function findPostgrestBin(): string | undefined {
  const candidates = [process.env.POSTGREST_BIN, "/tmp/pgrst/postgrest", "/usr/local/bin/postgrest"];
  return candidates.find((p): p is string => Boolean(p) && fs.existsSync(p as string));
}

/** Reports why the integration stack cannot run here, or undefined when it can. */
export function stackUnavailableReason(): string | undefined {
  if (!findPostgresBinDir()) return "PostgreSQL binaries not found (set PG_BIN_DIR; needs pgvector installed)";
  if (!findPostgrestBin()) return "PostgREST binary not found (set POSTGREST_BIN)";
  return undefined;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
    server.on("error", reject);
  });
}

function b64url(value: Buffer | string): string {
  return Buffer.from(value).toString("base64url");
}

function signJwt(secret: string, claims: Record<string, unknown>): string {
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = b64url(JSON.stringify(claims));
  const signature = createHmac("sha256", secret).update(`${header}.${payload}`).digest("base64url");
  return `${header}.${payload}.${signature}`;
}

async function waitFor(check: () => Promise<boolean>, what: string, timeoutMs = 30000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check().catch(() => false)) return;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/**
 * Starts the reverse proxy a hosted deployment puts in front of PostgREST:
 * it serves PostgREST under `/rest/v1` and refuses requests that do not carry the
 * key in both the `apikey` and `Authorization: Bearer` headers.
 */
function startGateway(
  postgrestPort: number,
  serviceRoleKey: string,
  requests: RecordedRequest[]
): Promise<{ server: http.Server; port: number }> {
  const server = http.createServer((req, res) => {
    const apikey = req.headers["apikey"];
    const auth = req.headers["authorization"];
    const url = req.url ?? "/";
    requests.push({
      method: req.method ?? "GET",
      path: url.split("?")[0],
      hadApikey: typeof apikey === "string",
      hadBearer: typeof auth === "string" && auth.startsWith("Bearer ")
    });

    if (!url.startsWith("/rest/v1/")) {
      res.writeHead(404).end();
      return;
    }
    if (apikey !== serviceRoleKey || auth !== `Bearer ${serviceRoleKey}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "Invalid or missing API key" }));
      return;
    }

    const upstream = http.request(
      {
        host: "127.0.0.1",
        port: postgrestPort,
        method: req.method,
        path: url.slice("/rest/v1".length),
        headers: { ...req.headers, host: `127.0.0.1:${postgrestPort}` }
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      }
    );
    upstream.on("error", () => res.writeHead(502).end());
    req.pipe(upstream);
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, port: (server.address() as net.AddressInfo).port });
    });
  });
}

/**
 * Local PostgreSQL (pgvector) + PostgREST behind a gateway, one database for the vector
 * store and a separate one standing in for the pipeline's own hosted Supabase project.
 */
export async function startStack(): Promise<Stack> {
  const pgBin = findPostgresBinDir();
  const postgrestBin = findPostgrestBin();
  if (!pgBin || !postgrestBin) throw new Error(stackUnavailableReason());

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vector-stack-"));
  const dataDir = path.join(root, "data");
  const socketDir = path.join(root, "sock");
  fs.mkdirSync(socketDir);
  const pgPort = await freePort();

  execFileSync(path.join(pgBin, "initdb"), ["-D", dataDir, "-U", "postgres", "--auth=trust", "-E", "UTF8"], {
    stdio: "ignore"
  });
  const postgres = spawn(
    path.join(pgBin, "postgres"),
    ["-D", dataDir, "-p", String(pgPort), "-k", socketDir, "-c", "listen_addresses=127.0.0.1", "-c", "fsync=off"],
    { stdio: "ignore" }
  );
  const children: ChildProcess[] = [postgres];
  const servers: http.Server[] = [];

  const psql = (database: string, statement: string, file = false): string => {
    const args = ["-h", "127.0.0.1", "-p", String(pgPort), "-U", "postgres", "-d", database, "-v", "ON_ERROR_STOP=1", "-tA"];
    args.push(...(file ? ["-f", statement] : ["-c", statement]));
    return execFileSync(path.join(pgBin, "psql"), args, { encoding: "utf8" });
  };

  await waitFor(async () => {
    execFileSync(path.join(pgBin, "pg_isready"), ["-h", "127.0.0.1", "-p", String(pgPort)], { stdio: "ignore" });
    return true;
  }, "postgres");

  psql("postgres", "create database memory_db");
  psql("postgres", "create database pipeline_db");
  // Roles are cluster-wide; create them once.
  psql("memory_db", path.join(fixtures, "roles.sql"), true);
  psql("memory_db", path.join(fixtures, "memory-schema.sql"), true);
  psql("memory_db", path.join(fixtures, "memory-schema-patch-l2-squared.sql"), true);
  psql("pipeline_db", path.join(fixtures, "pipeline-schema.sql"), true);
  psql("pipeline_db", "grant usage on schema public to service_role");

  async function startRest(database: string, name: string): Promise<RestService> {
    const jwtSecret = `${name}-jwt-secret-for-local-tests-only-0123456789`;
    const serviceRoleKey = signJwt(jwtSecret, { role: "service_role", iss: "test" });
    const port = await freePort();
    const rest = spawn(postgrestBin as string, [], {
      stdio: "ignore",
      env: {
        PATH: process.env.PATH ?? "",
        PGRST_DB_URI: `postgres://authenticator:authenticator@127.0.0.1:${pgPort}/${database}`,
        PGRST_DB_SCHEMAS: "public",
        PGRST_DB_ANON_ROLE: "anon",
        PGRST_JWT_SECRET: jwtSecret,
        PGRST_SERVER_HOST: "127.0.0.1",
        PGRST_SERVER_PORT: String(port),
        PGRST_DB_MAX_ROWS: "1000"
      }
    });
    children.push(rest);
    await waitFor(async () => (await fetch(`http://127.0.0.1:${port}/`)).status < 500, `postgrest (${name})`);

    const requests: RecordedRequest[] = [];
    const gateway = await startGateway(port, serviceRoleKey, requests);
    servers.push(gateway.server);
    return { url: `http://127.0.0.1:${gateway.port}`, serviceRoleKey, database, requests };
  }

  const memory = await startRest("memory_db", "memory");
  const pipeline = await startRest("pipeline_db", "pipeline");

  return {
    memory,
    pipeline,
    sql: (service, statement) => psql(service.database, statement),
    async stop() {
      for (const server of servers) server.close();
      for (const child of children.reverse()) {
        child.kill("SIGTERM");
        await new Promise<void>((resolve) => {
          if (child.exitCode !== null) return resolve();
          child.once("exit", () => resolve());
          setTimeout(resolve, 5000).unref();
        });
      }
      fs.rmSync(root, { recursive: true, force: true });
    }
  };
}
