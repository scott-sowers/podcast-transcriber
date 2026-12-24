import "../env.js";
import { z } from "zod";

export type MemoryDbConfig = {
  /** Base URL of the vector database deployment, without `/rest/v1`. */
  url: string;
  serviceRoleKey: string;
};

const schema = z.object({
  MEMORY_DB_URL: z
    .string({ required_error: "MEMORY_DB_URL is required" })
    .min(1, "MEMORY_DB_URL is required"),
  MEMORY_DB_SERVICE_ROLE_KEY: z
    .string({ required_error: "MEMORY_DB_SERVICE_ROLE_KEY is required" })
    .min(1, "MEMORY_DB_SERVICE_ROLE_KEY is required")
});

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export function normalizeMemoryDbUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error("MEMORY_DB_URL is not a valid URL");
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname))) {
    throw new Error("MEMORY_DB_URL must use https:// (the service role key is sent with every request)");
  }
  const pathname = url.pathname.replace(/\/+$/, "").replace(/\/rest\/v1$/, "");
  return `${url.origin}${pathname}`;
}

export function loadMemoryDbConfig(env: NodeJS.ProcessEnv = process.env): MemoryDbConfig {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    throw new Error(parsed.error.issues.map((i) => i.message).join("; "));
  }
  return {
    url: normalizeMemoryDbUrl(parsed.data.MEMORY_DB_URL),
    serviceRoleKey: parsed.data.MEMORY_DB_SERVICE_ROLE_KEY.trim()
  };
}
