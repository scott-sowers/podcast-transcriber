import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Logger } from "./logger.js";
import { SearchService } from "./search-service.js";
import { registerTools } from "./tools.js";

export const SERVER_NAME = "memory-search";
export const SERVER_VERSION = "1.0.0";

export function createMcpServer(service: SearchService, logger: Logger): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      instructions:
        "Read-only search over private meeting transcripts, podcast transcripts and notes. " +
        "Call list_collections first to see what exists. Prefer semantic_search for questions, keyword_search for exact names or terms, and get_documents to read full text."
    }
  );
  registerTools(server, service, logger);
  return server;
}
