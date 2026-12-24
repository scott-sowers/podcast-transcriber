import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import http, { IncomingMessage, ServerResponse } from "node:http";
import { Authenticator } from "./auth.js";
import { Logger } from "./logger.js";

const MAX_BODY_BYTES = 1024 * 1024;

export type HttpAppOptions = {
  authenticator: Authenticator;
  createServer: () => McpServer;
  logger: Logger;
};

class BodyTooLargeError extends Error {}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new BodyTooLargeError();
    chunks.push(chunk as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function sendText(res: ServerResponse, status: number, body: string, headers: http.OutgoingHttpHeaders = {}): void {
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", ...headers });
  res.end(body);
}

function sendJsonRpcError(res: ServerResponse, status: number, code: number, message: string): void {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }));
}

/**
 * Request handler for the remote MCP server.
 *
 * - `GET /healthz` is the only unauthenticated route and reveals nothing but "ok".
 * - Every other request must authenticate. Failures get a bare 404, never 401/403, because
 *   some clients start an OAuth flow on 401; this also covers OAuth discovery probes
 *   (`/.well-known/*`, `/register`, ...) and makes the service look like it has no other routes.
 * - `/mcp` is stateless streamable HTTP: a fresh server and transport per POST.
 *
 * Nothing here logs the URL, query string or headers (the token can be in any of them).
 */
export function createRequestListener(options: HttpAppOptions) {
  const { authenticator, createServer, logger } = options;

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const started = Date.now();
    let route = "other";

    res.on("finish", () => {
      logger.info("request", { method: req.method, route, status: res.statusCode, ms: Date.now() - started });
    });

    try {
      const url = new URL(req.url ?? "/", "http://placeholder");

      if (url.pathname === "/healthz" && (req.method === "GET" || req.method === "HEAD")) {
        route = "healthz";
        sendText(res, 200, req.method === "HEAD" ? "" : "ok");
        return;
      }

      const authorized = await authenticator.authenticate({ headers: req.headers, query: url.searchParams });
      if (!authorized) {
        sendText(res, 404, "Not Found");
        return;
      }

      if (url.pathname !== "/mcp") {
        sendText(res, 404, "Not Found");
        return;
      }
      route = "mcp";

      if (req.method !== "POST") {
        sendText(res, 405, "Method Not Allowed", { Allow: "POST" });
        return;
      }

      // Keep the token out of anything downstream that might see the request URL.
      req.url = "/mcp";

      let body: unknown;
      try {
        body = await readJsonBody(req);
      } catch (error) {
        if (error instanceof BodyTooLargeError) {
          sendJsonRpcError(res, 413, -32600, "Request body too large");
        } else {
          sendJsonRpcError(res, 400, -32700, "Parse error");
        }
        return;
      }

      const server = createServer();
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true
      });
      res.on("close", () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (error) {
      logger.error("request_failed", { route, error: (error as Error)?.name });
      if (!res.headersSent) {
        sendJsonRpcError(res, 500, -32603, "Internal server error");
      } else {
        res.end();
      }
    }
  };
}
