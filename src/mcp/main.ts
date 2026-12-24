import http from "node:http";
import { EmbedderRegistry } from "../embeddings/registry.js";
import { PostgrestClient } from "../memory-db/postgrest.js";
import { MemoryStore } from "../memory-db/store.js";
import { AnyOfAuthenticator, StaticTokenAuthenticator } from "./auth.js";
import { loadMcpConfig } from "./config.js";
import { createRequestListener } from "./http.js";
import { jsonLogger } from "./logger.js";
import { SearchService } from "./search-service.js";
import { createMcpServer } from "./server.js";

function main(): void {
  const config = loadMcpConfig();

  // Throws without a usable MCP_AUTH_TOKEN: the server never starts unauthenticated.
  const authenticator = new AnyOfAuthenticator([new StaticTokenAuthenticator(config.authToken)]);

  const store = new MemoryStore(
    new PostgrestClient({ url: config.memoryDb.url, serviceRoleKey: config.memoryDb.serviceRoleKey })
  );
  const embedders = new EmbedderRegistry({ openAiApiKey: config.openAiApiKey });
  const service = new SearchService(store, embedders);

  // Load the local model in the background so the first semantic query is not slow.
  embedders.minilm.warm().catch((error: unknown) => {
    jsonLogger.error("model_warmup_failed", { error: (error as Error)?.name });
  });

  const server = http.createServer(
    createRequestListener({
      authenticator,
      createServer: () => createMcpServer(service, jsonLogger),
      logger: jsonLogger
    })
  );
  server.requestTimeout = 120_000;
  server.listen(config.port, "0.0.0.0", () => {
    jsonLogger.info("listening", { port: config.port, openai: config.openAiApiKey !== undefined });
  });

  const shutdown = () => server.close(() => process.exit(0));
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
