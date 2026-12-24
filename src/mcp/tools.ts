import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { Logger } from "./logger.js";
import { SearchService, toToolError } from "./search-service.js";

const collections = z
  .array(z.string().min(1).max(200))
  .max(50)
  .optional()
  .describe("Collection names to search. Omit for all collections (see list_collections).");

const metadataFilter = z
  .record(z.unknown())
  .optional()
  .describe(
    'Chroma-style metadata filter, e.g. {"podcast_slug": "30mpc"} or {"$and": [{"published_at": {"$gte": "2024-01-01"}}, {"title": {"$in": ["A", "B"]}}]}. ' +
      "Operators: $eq $ne $gt $gte $lt $lte $in $nin, combined with $and / $or."
  );

const docMaxChars = (fallback: number) =>
  z
    .number()
    .int()
    .min(0)
    .max(100_000)
    .default(fallback)
    .describe("Truncate each returned document to this many characters (0 = no truncation). Fetch full text with get_documents.");

const limit = z.number().int().min(1).max(50).default(10).describe("Maximum number of results (1-50).");

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

export function registerTools(server: McpServer, service: SearchService, logger: Logger): void {
  const run = async <T>(tool: string, work: () => Promise<T>) => {
    const started = Date.now();
    try {
      const result = await work();
      logger.info("tool", { tool, ok: true, ms: Date.now() - started });
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
    } catch (error) {
      const toolError = toToolError(error);
      logger.error("tool", { tool, ok: false, ms: Date.now() - started, error: (error as Error)?.name });
      return { content: [{ type: "text" as const, text: toolError.message }], isError: true };
    }
  };

  server.registerTool(
    "list_collections",
    {
      title: "List collections",
      description:
        "List the searchable collections with chunk counts, embedding model, distance metric and whether semantic search is currently available for each.",
      inputSchema: {},
      annotations: READ_ONLY
    },
    () => run("list_collections", () => service.listCollections())
  );

  server.registerTool(
    "semantic_search",
    {
      title: "Semantic search",
      description:
        "Meaning-based search. The query is embedded with the model each collection was built with, so collections that use different models are searched separately and their results interleaved by rank " +
        "(scores from different models are not comparable). If one model is unavailable the others still return results and the failure is reported under `errors`. " +
        "`similarity` is cosine similarity (higher is better); `distance` is the database's native distance (lower is better).",
      inputSchema: {
        query: z.string().min(1).max(4000).describe("Natural-language query."),
        collections,
        metadata_filter: metadataFilter,
        document_contains: z.string().min(1).max(500).optional().describe("Only chunks whose text contains this exact substring."),
        document_query: z.string().min(1).max(500).optional().describe("Only chunks matching this keyword query (websearch syntax)."),
        limit,
        document_max_chars: docMaxChars(1500)
      },
      annotations: READ_ONLY
    },
    (args) => run("semantic_search", () => service.semanticSearch(args))
  );

  server.registerTool(
    "keyword_search",
    {
      title: "Keyword search",
      description:
        "Full-text keyword search (English stemming). Supports quoted phrases, `or`, and `-excluded` terms. Works for every collection and needs no embedding service. Ranked by relevance (`rank`, higher is better).",
      inputSchema: {
        query: z.string().min(1).max(500).describe("Keywords or a websearch-style query."),
        collections,
        metadata_filter: metadataFilter,
        limit,
        document_max_chars: docMaxChars(1500)
      },
      annotations: READ_ONLY
    },
    (args) => run("keyword_search", () => service.keywordSearch(args))
  );

  server.registerTool(
    "get_documents",
    {
      title: "Get documents",
      description:
        "Fetch stored chunks directly, by id and/or metadata filter, with paging (stable order). Use it to read the full text of a search hit or to list all chunks of an episode. " +
        "Pass `next_offset` from the previous response as `offset` to get the next page.",
      inputSchema: {
        collections,
        ids: z.array(z.string().min(1).max(500)).max(100).optional().describe("Chunk ids as returned in `id` by search results."),
        metadata_filter: metadataFilter,
        limit: z.number().int().min(1).max(50).default(10).describe("Page size (1-50)."),
        offset: z.number().int().min(0).default(0).describe("Number of matching chunks to skip."),
        document_max_chars: docMaxChars(0)
      },
      annotations: READ_ONLY
    },
    (args) => run("get_documents", () => service.getDocuments(args))
  );
}
