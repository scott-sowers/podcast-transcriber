export class PostgrestError extends Error {
  constructor(
    message: string,
    readonly status: number | undefined,
    readonly code?: string
  ) {
    super(message);
    this.name = "PostgrestError";
  }
}

export type PostgrestClientOptions = {
  url: string;
  serviceRoleKey: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxAttempts?: number;
  retryDelayMs?: number;
};

export type RequestOptions = {
  query?: URLSearchParams;
  body?: unknown;
  prefer?: string[];
  signal?: AbortSignal;
};

export type PostgrestResponse<T> = {
  data: T;
  status: number;
  /** Total row count from the Content-Range header when `count=exact` was requested. */
  total?: number;
};

const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);

function truncate(text: string, max = 300): string {
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

/**
 * Minimal PostgREST client. Every operation this project performs is idempotent
 * (reads, merge-duplicates upserts, deletes), so transient failures are retried.
 *
 * Error messages deliberately carry only PostgREST's `message` and `code`: `details`
 * can echo the failing row (document text and embedding), and request headers hold the
 * service role key, so neither ever reaches an error, log line or tool response.
 */
export class PostgrestClient {
  private readonly baseUrl: string;
  private readonly key: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxAttempts: number;
  private readonly retryDelayMs: number;

  constructor(options: PostgrestClientOptions) {
    this.baseUrl = `${options.url.replace(/\/+$/, "")}/rest/v1`;
    this.key = options.serviceRoleKey;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.maxAttempts = options.maxAttempts ?? 3;
    this.retryDelayMs = options.retryDelayMs ?? 400;
  }

  async request<T>(method: string, path: string, options: RequestOptions = {}): Promise<PostgrestResponse<T>> {
    const query = options.query?.toString();
    const url = `${this.baseUrl}${path}${query ? `?${query}` : ""}`;
    const label = `${method} ${path}`;
    const headers: Record<string, string> = {
      apikey: this.key,
      Authorization: `Bearer ${this.key}`,
      Accept: "application/json"
    };
    if (options.body !== undefined) headers["Content-Type"] = "application/json";
    if (options.prefer?.length) headers["Prefer"] = options.prefer.join(",");

    let lastError: PostgrestError | undefined;
    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      if (attempt > 1) {
        await new Promise((resolve) => setTimeout(resolve, this.retryDelayMs * 2 ** (attempt - 2)));
      }
      try {
        const signal = options.signal
          ? AbortSignal.any([options.signal, AbortSignal.timeout(this.timeoutMs)])
          : AbortSignal.timeout(this.timeoutMs);
        const response = await this.fetchImpl(url, {
          method,
          headers,
          body: options.body === undefined ? undefined : JSON.stringify(options.body),
          signal
        });

        if (response.ok) {
          const text = await response.text();
          const range = response.headers.get("content-range");
          const totalPart = range?.split("/")[1];
          return {
            data: (text ? JSON.parse(text) : null) as T,
            status: response.status,
            total: totalPart && totalPart !== "*" ? Number(totalPart) : undefined
          };
        }

        let message = `HTTP ${response.status}`;
        let code: string | undefined;
        try {
          const parsed = (await response.json()) as { message?: unknown; code?: unknown };
          if (typeof parsed.message === "string") message = truncate(parsed.message);
          if (typeof parsed.code === "string") code = parsed.code;
        } catch {
          // non-JSON error body (gateway page); keep the status only
        }
        lastError = new PostgrestError(
          `Vector database request failed (${label}): ${message}${code ? ` [${code}]` : ""}`,
          response.status,
          code
        );
        if (!RETRYABLE_STATUS.has(response.status)) throw lastError;
      } catch (error) {
        if (error instanceof PostgrestError) {
          if (!RETRYABLE_STATUS.has(error.status ?? 0)) throw error;
          lastError = error;
        } else if (options.signal?.aborted) {
          throw new PostgrestError(`Vector database request aborted (${label})`, undefined);
        } else {
          const reason = error instanceof Error && error.name === "TimeoutError" ? "timed out" : "network error";
          lastError = new PostgrestError(`Vector database request failed (${label}): ${reason}`, undefined);
        }
      }
    }
    throw lastError ?? new PostgrestError(`Vector database request failed (${label})`, undefined);
  }

  async rpc<T>(fn: string, args: Record<string, unknown>): Promise<T> {
    return (await this.request<T>("POST", `/rpc/${fn}`, { body: args })).data;
  }
}
