# Podcast Transcriber

Simple CLI app that:
1. Reads a podcast RSS feed
2. Transcribes episodes with Deepgram
3. Stores transcript files in a GitHub repo
4. Skips episodes that are already transcribed
5. Lets you transcribe one specific episode on demand
6. Syncs transcripts to a pgvector database and serves them through a read-only MCP search server

## Requirements

- Node.js 20+
- Deepgram API key
- GitHub token with `repo` scope for the target repository

## Setup

```bash
cd podcast-transcriber
pnpm install
cp .env.example .env
```

Populate `.env`:

```bash
DEEPGRAM_API_KEY=...
GITHUB_TOKEN=...
GITHUB_OWNER=your-github-org-or-user
GITHUB_REPO=your-target-repo
GITHUB_BRANCH=main
TRANSCRIPT_BASE_PATH=transcripts
SUPABASE_URL=https://<project-ref>.supabase.co
SUPABASE_SECRET_KEY=...
# Vector database (separate from the Supabase project above)
MEMORY_DB_URL=https://<vector-db-host>
MEMORY_DB_SERVICE_ROLE_KEY=...
```

## Commands

Sync all un-transcribed episodes from a feed:

```bash
pnpm sync -- --feed https://example.com/podcast.rss
```

Sync only the next N un-transcribed episodes:

```bash
pnpm sync -- --feed https://example.com/podcast.rss --limit 5
```

Sync oldest-first instead of newest-first:

```bash
pnpm sync -- --feed https://example.com/podcast.rss --order oldest --limit 5
```

Transcribe one specific episode:

```bash
pnpm episode -- --feed https://example.com/podcast.rss --selector "exact-guid-or-episode-link-or-title"
```

Dry run (no writes):

```bash
pnpm sync -- --feed https://example.com/podcast.rss --dry-run
pnpm episode -- --feed https://example.com/podcast.rss --selector "..." --dry-run
```

Sync transcripts to the vector database:

```bash
pnpm sync:vectors -- --collection 30mpc --podcast 30mpc
```

Options: `--limit N` (default 100 episodes per run), `--max-bytes 12000` (chunk size), `--dry-run`
(reads and chunks, but embeds and writes nothing). The command exits **nonzero if any episode
fails**, so a scheduler sees the failure.

Production cron (Railway):

```bash
pnpm sync -- --feed https://feeds.megaphone.fm/30mpc --limit 5 && pnpm sync:vectors -- --collection 30mpc --podcast 30mpc
```

`pnpm sync:chroma` still works as a deprecated alias of `sync:vectors` (it prints a warning), so an
old cron command keeps running until it is edited.

## Output format

For each episode, the app writes:

- `transcripts/<podcast-slug>/<episode-slug>.md` (single canonical transcript file)

Duplicate prevention/state is stored in Supabase table `public.podcast_transcripts`, keyed by
`podcast_slug + episode_id` (and unique `key`).

## Supabase schema

The table is created via Supabase MCP migration:

- table: `public.podcast_transcripts`
- unique: `(podcast_slug, episode_id)` and `key`
- columns include transcript metadata (`transcript_path`, `content_hash`, Deepgram fields, timestamps)
- Vector sync state columns (historical `chroma_` names): `chroma_collection`, `chroma_document_id`, `chroma_synced_at`, `chroma_last_content_hash`, `chroma_sync_error`

## Vector sync behavior

Vectors live in a self-hosted Supabase (Postgres + pgvector), reached **only** over HTTPS through
PostgREST at `<MEMORY_DB_URL>/rest/v1` with the service role key sent in both the `apikey` and
`Authorization: Bearer` headers. It is a different database from the `SUPABASE_URL` project that
holds `podcast_transcripts`; the two use different variables and are never mixed.

- Pending episodes come from `podcast_transcripts`: never synced, or `content_hash` differs from the
  last synced hash. Sync state is kept in the historical `chroma_*` columns (`chroma_synced_at`,
  `chroma_last_content_hash`, ...). They keep their names so episodes that were already synced stay
  synced; no schema change is needed.
- The transcript markdown is fetched from GitHub, chunked by byte size at paragraph boundaries
  (`--max-bytes`, default 12000), embedded locally with `all-MiniLM-L6-v2` (the same model, pooling and
  normalization the Chroma-era default embedding function used, so new rows sit in the same vector
  space as existing ones) and upserted into `memory_chunks`.
- Chunk ids are `<podcast>::<episode_id>::chunk:<n>` and the metadata keys are unchanged, so a re-run
  rewrites the same rows (upsert on `(collection, chroma_id)`): it is idempotent.
- After the upsert, chunks of that episode beyond the new chunk count are deleted, so a shorter
  transcript never leaves stale chunks.
- The target collection must already exist in `memory_collections` and be a 384-dimension MiniLM
  collection; the sync refuses to create collections or to write into another embedding space.
- Failures are recorded per episode in `chroma_sync_error`, the run continues with the next episode,
  and the process exits 1 if any episode failed. Failed episodes are retried by the next run.

The first run loads the embedding model (about 25 MB, downloaded from Hugging Face and cached).

## MCP search server

A read-only remote MCP server (streamable HTTP) over the same vector database. It is a separate
process from the cron job and is deployed as its own Railway service from this repository.

Tools:

| Tool | Purpose |
| --- | --- |
| `list_collections` | Collections with chunk counts, embedding model, distance metric and whether semantic search is currently available |
| `semantic_search` | Meaning-based search. Queries are embedded with each collection's own model; collections that use different models are searched separately and interleaved by rank. A failing model (for example a missing OpenAI key) yields partial results plus a clear error for those collections |
| `keyword_search` | Full-text search (phrases, `or`, `-exclude`) over any collection |
| `get_documents` | Fetch chunks by id and/or metadata filter with paging (`limit`, `offset`, `next_offset`) |

`metadata_filter` takes Chroma-style operators: equality, `$eq $ne $gt $gte $lt $lte $in $nin`, combined
with `$and` / `$or`. `meeting-transcripts` uses 1536-dimension OpenAI `text-embedding-ada-002` vectors, so
semantic search over it needs `OPENAI_API_KEY`; everything else works without it.

Endpoints:

- `POST /mcp`: MCP over streamable HTTP (stateless; `GET /mcp` is 405).
- `GET /healthz`: unauthenticated, returns `ok` and nothing else.
- Everything else, and every request without a valid token, gets `404` (never `401`, because some clients
  start an OAuth flow on 401). This includes OAuth discovery probes under `/.well-known/`.

Authentication: one static secret in `MCP_AUTH_TOKEN` (at least 16 characters, for example
`openssl rand -hex 32`), accepted as `Authorization: Bearer <token>`, `X-API-Key: <token>` or
`?token=<token>`. Comparison is constant time. The server **refuses to start** without the secret. Request
logs contain only method, route, status and duration: never URLs, query strings, headers, query text or
document content. Prefer the header forms: a `?token=` URL can be recorded by proxies and clients.
Authentication lives in `src/mcp/auth.ts` behind an `Authenticator` interface; add another method by
implementing it and adding it to `AnyOfAuthenticator` in `src/mcp/main.ts`.

Run locally:

```bash
MEMORY_DB_URL=... MEMORY_DB_SERVICE_ROLE_KEY=... MCP_AUTH_TOKEN=$(openssl rand -hex 32) OPENAI_API_KEY=... pnpm mcp
```

Client configuration: point the client at `https://<mcp-service-domain>/mcp` with the token (for example a
`Authorization: Bearer <token>` header).

## Deployment (Railway)

Two services from this repository, with independent settings:

| | Cron service | MCP service |
| --- | --- | --- |
| Build | (unchanged) | `pnpm install --frozen-lockfile && pnpm build` |
| Start / command | `pnpm sync -- --feed https://feeds.megaphone.fm/30mpc --limit 5 && pnpm sync:vectors -- --collection 30mpc --podcast 30mpc` | `pnpm mcp:start` |
| Health check | n/a | `/healthz` |

Environment variables:

- Cron service: `DEEPGRAM_API_KEY`, `GITHUB_TOKEN`, `GITHUB_OWNER`, `GITHUB_REPO`, `GITHUB_BRANCH` (optional),
  `TRANSCRIPT_BASE_PATH` (optional), `SUPABASE_URL`, `SUPABASE_SECRET_KEY`, `MEMORY_DB_URL`,
  `MEMORY_DB_SERVICE_ROLE_KEY`.
- MCP service: `MEMORY_DB_URL`, `MEMORY_DB_SERVICE_ROLE_KEY`, `MCP_AUTH_TOKEN`, `OPENAI_API_KEY` (optional;
  needed only for `meeting-transcripts`), `PORT` (set by Railway).

`railway.mcp.json` holds the MCP service's build, start and health check settings; point that service's
"Config as code" file path at it. The cron service does not read it.

## Tests

```bash
pnpm check        # type-check sources and tests
pnpm test:unit    # fast tests, no external services
pnpm test         # unit + integration
```

Integration tests run against a real local PostgreSQL 17 with pgvector and a real PostgREST behind a
gateway that enforces the `apikey` + `Authorization` contract, using the schema in `test/fixtures/`. They
need `PG_BIN_DIR` (PostgreSQL binaries with pgvector; auto-detected under `/usr/lib/postgresql`) and
`POSTGREST_BIN` (PostgREST binary; `/tmp/pgrst/postgrest` is also tried). Without them those tests are
skipped and say so. OpenAI and GitHub are replaced by local fakes.

## Trigger.dev

This version is a direct CLI flow (simple and easy to operate via cron/GitHub Actions). If you want, I can add Trigger.dev tasks next so each episode transcription runs as a managed async job.
