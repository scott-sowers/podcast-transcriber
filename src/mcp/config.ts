import "../env.js";
import { loadMemoryDbConfig, MemoryDbConfig } from "../memory-db/config.js";

export type McpConfig = {
  port: number;
  authToken: string | undefined;
  memoryDb: MemoryDbConfig;
  openAiApiKey: string | undefined;
};

export function loadMcpConfig(env: NodeJS.ProcessEnv = process.env): McpConfig {
  const port = Number(env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("PORT must be an integer between 1 and 65535");
  }
  return {
    port,
    authToken: env.MCP_AUTH_TOKEN,
    memoryDb: loadMemoryDbConfig(env),
    openAiApiKey: env.OPENAI_API_KEY?.trim() || undefined
  };
}
