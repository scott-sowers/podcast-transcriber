import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";

/** The parts of a request an authenticator may look at. */
export type AuthRequest = {
  headers: IncomingHttpHeaders;
  query: URLSearchParams;
};

/**
 * Pluggable request authentication. Another method (OAuth, mTLS, per-user keys, ...) is
 * added by implementing this interface and passing it to `AnyOfAuthenticator`.
 */
export interface Authenticator {
  authenticate(request: AuthRequest): boolean | Promise<boolean>;
}

const MIN_TOKEN_LENGTH = 16;

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/** Constant-time string comparison; hashing first hides the length of the secret as well. */
export function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(digest(a), digest(b));
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * Static shared secret, accepted as `Authorization: Bearer <token>`, `X-API-Key: <token>`
 * or `?token=<token>`, matching the connector this server replaces.
 *
 * Fails closed: constructing it without a usable secret throws, so a server can never
 * start in an unauthenticated state.
 */
export class StaticTokenAuthenticator implements Authenticator {
  private readonly secret: string;

  constructor(secret: string | undefined) {
    const trimmed = secret?.trim();
    if (!trimmed) {
      throw new Error("MCP_AUTH_TOKEN is not set; refusing to start without authentication");
    }
    if (trimmed.length < MIN_TOKEN_LENGTH) {
      throw new Error(`MCP_AUTH_TOKEN must be at least ${MIN_TOKEN_LENGTH} characters (try: openssl rand -hex 32)`);
    }
    this.secret = trimmed;
  }

  authenticate(request: AuthRequest): boolean {
    const candidates: string[] = [];

    const authorization = firstHeader(request.headers["authorization"]);
    const bearer = authorization?.match(/^Bearer\s+(.+)$/i);
    if (bearer) candidates.push(bearer[1].trim());

    const apiKey = firstHeader(request.headers["x-api-key"]);
    if (apiKey) candidates.push(apiKey.trim());

    const queryToken = request.query.get("token");
    if (queryToken) candidates.push(queryToken);

    // Every candidate is compared (no early exit) so timing does not reveal which source matched.
    let ok = false;
    for (const candidate of candidates) {
      if (safeEqual(candidate, this.secret)) ok = true;
    }
    return ok;
  }
}

/** Accepts a request when any configured authenticator accepts it. With none configured, nothing is accepted. */
export class AnyOfAuthenticator implements Authenticator {
  constructor(private readonly authenticators: Authenticator[]) {}

  async authenticate(request: AuthRequest): Promise<boolean> {
    let ok = false;
    for (const authenticator of this.authenticators) {
      if (await authenticator.authenticate(request)) ok = true;
    }
    return ok;
  }
}
