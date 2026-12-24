import { getConfig } from "./config.js";
import { MiniLmEmbedder } from "./embeddings/minilm.js";
import { GithubStore } from "./github-store.js";
import { loadMemoryDbConfig } from "./memory-db/config.js";
import { PostgrestClient } from "./memory-db/postgrest.js";
import { MemoryStore } from "./memory-db/store.js";
import { SupabaseStore } from "./supabase-store.js";
import { exitCodeFor, runVectorSync } from "./vector-sync.js";

function parseFlag(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  if (index < 0) return undefined;
  return process.argv[index + 1];
}

function parsePositiveInt(name: string, fallback: number, min: number): number {
  const raw = parseFlag(name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`Invalid --${name} value. Use an integer >= ${min}.`);
  }
  return value;
}

async function main(): Promise<number> {
  if (process.env.npm_lifecycle_event === "sync:chroma") {
    console.warn("`sync:chroma` is a deprecated alias of `sync:vectors`; Chroma is no longer used. Update the cron command.");
  }

  const config = getConfig();
  const memoryDb = loadMemoryDbConfig();

  const collection = parseFlag("collection") || "podcast-transcripts";
  const limit = parsePositiveInt("limit", 100, 1);
  const maxBytes = parsePositiveInt("max-bytes", 12000, 1000);
  const dryRun = process.argv.includes("--dry-run");

  const result = await runVectorSync(
    {
      transcripts: new SupabaseStore(config.SUPABASE_URL, config.SUPABASE_SECRET_KEY),
      github: new GithubStore(
        config.GITHUB_TOKEN,
        config.GITHUB_OWNER,
        config.GITHUB_REPO,
        config.GITHUB_BRANCH,
        config.GITHUB_API_URL
      ),
      memory: new MemoryStore(new PostgrestClient({ url: memoryDb.url, serviceRoleKey: memoryDb.serviceRoleKey })),
      embedder: new MiniLmEmbedder()
    },
    { collection, podcastSlug: parseFlag("podcast"), limit, maxBytes, dryRun }
  );

  if (result.failures.length > 0) {
    console.error("Failed episodes:");
    for (const failure of result.failures) {
      console.error(`  - ${failure.episodeKey}: ${failure.reason}`);
    }
  }
  return exitCodeFor(result);
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
);
