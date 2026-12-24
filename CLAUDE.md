# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

TypeScript CLI that transcribes podcast episodes from RSS feeds using Deepgram, stores markdown transcripts in a GitHub repo, indexes metadata in Supabase, and syncs chunk embeddings to a self-hosted pgvector database (reached via PostgREST). A separate read-only MCP server searches that database.

## Commands

```bash
pnpm install                # Install dependencies
pnpm build                  # Compile TypeScript to dist/
pnpm check                  # Type-check without emitting (use this to verify changes)
pnpm sync -- --feed <url> [--limit N] [--order newest|oldest] [--dry-run]
pnpm episode -- --feed <url> --selector <guid|link|title> [--dry-run]
pnpm sync:vectors -- --collection <name> [--podcast <slug>] [--limit N] [--max-bytes 12000] [--dry-run]
pnpm sync:chroma            # deprecated alias of sync:vectors (kept so the old cron command still runs)
pnpm mcp                    # MCP search server (tsx); production: pnpm build && pnpm mcp:start
pnpm test:unit              # fast tests, no external services
pnpm test                   # unit + integration (needs local PostgreSQL+pgvector and PostgREST, otherwise skipped)
```

There is no linting configured.

## Architecture

**Data flow:** RSS Feed → Deepgram transcription → GitHub markdown file → Supabase metadata row → chunks + local MiniLM embeddings → pgvector DB (`memory_chunks`) → MCP search server

Key modules in `src/`:
- **cli.ts** — Entry point. Hand-rolled flag parsing, dispatches to `app.ts` functions.
- **app.ts** — Core orchestration: `syncUntranscribedEpisodes()` and `transcribeSingleEpisode()`. Composes all other modules.
- **config.ts** — Loads `.env` with dotenv, validates with Zod schema. All env vars accessed via `getConfig()`.
- **rss.ts** — Parses RSS feeds with `fast-xml-parser`, extracts `Episode` objects.
- **transcribe.ts** — Calls Deepgram SDK (nova-2 model, smart formatting, diarization).
- **github-store.ts** — Octokit wrapper for file CRUD (upsert, read, list) against a target repo.
- **supabase-store.ts** — Supabase client for the `public.podcast_transcripts` table (upsert, query, pagination).
- **vector-sync.ts** — `runVectorSync()`: reads pending transcripts from Supabase, fetches markdown from GitHub, chunks, embeds, upserts to `memory_chunks`, deletes stale chunks, records state. Pure logic over injected dependencies (unit-tested). `exitCodeFor()` makes any failed episode a nonzero exit.
- **vector-sync-cli.ts** — Entry point for `pnpm sync:vectors` (and the `sync:chroma` alias). Wires real dependencies from env.
- **chunking.ts** — Byte-size paragraph chunking. Unchanged from the Chroma era; changing it changes chunk ids/boundaries.
- **embeddings/** — `minilm.ts` (local all-MiniLM-L6-v2 via `@huggingface/transformers`, fp32, mean pooling, normalized: must match the vectors already stored), `openai.ts` (query embeddings for 1536-dim collections), `registry.ts` (picks the embedder per collection from `embedding_model`/`dimension`).
- **memory-db/** — Everything that talks to the vector DB: `config.ts` (`MEMORY_DB_URL`, `MEMORY_DB_SERVICE_ROLE_KEY`), `postgrest.ts` (fetch client, sends the key in both `apikey` and `Authorization`, retries, never puts details/keys in errors), `store.ts` (upsert/delete/search/get), `metadata-filter.ts` (Chroma-style filter validation and PostgREST translation).
- **mcp/** — Remote MCP server. `main.ts` (entry), `http.ts` (routing; only `/healthz` is public, everything else unauthorized is 404), `auth.ts` (`Authenticator` interface + static token), `search-service.ts` (tool logic), `tools.ts` (MCP registration), `logger.ts`.
- **env.ts** — Loads `.env` once; imported by both config modules.
- **types.ts** — `Episode` and `TranscriptIndexEntry` type definitions.
- **utils.ts** — `safeSlug()`, `shortHash()` (16-char SHA256), `getPodcastSlug()`, `getEpisodeFileSlug()`.

## Key Conventions

- **ESM project** (`"type": "module"` in package.json). All local imports use `.js` extension (e.g., `./config.js`).
- **Strict TypeScript** with ES2022 target and NodeNext module resolution.
- **Package manager**: pnpm (lockfile: `pnpm-lock.yaml`).
- **Node.js 20+** required.
- **Deduplication key**: `{podcastSlug}::{episodeId}` stored in Supabase with unique constraints.
- **Content hashing**: 16-char SHA256 hash tracks transcript changes for vector re-sync.
- **Transcript path pattern**: `{TRANSCRIPT_BASE_PATH}/{podcastSlug}/{episodeSlug}.md`
- **Two different Supabase databases.** `SUPABASE_URL`/`SUPABASE_SECRET_KEY` = hosted project with `podcast_transcripts` and sync state. `MEMORY_DB_URL`/`MEMORY_DB_SERVICE_ROLE_KEY` = vector database. Never reuse one's variables for the other.
- **Sync state keeps the legacy `chroma_*` column names** (`chroma_synced_at`, `chroma_last_content_hash`, ...). Do not add parallel columns: that would re-sync every episode. Store methods are named `*VectorSync*`.
- **Vector DB contract** (schema reference in `test/fixtures/`): rows are unique on `(collection, chroma_id)`; chunk ids are `<podcast>::<episode_id>::chunk:<n>`; exactly one of `embedding_384`/`embedding_1536` is set; `search_memory` errors if the selected collections mix dimensions, so search is always split per embedding model; `search_memory(match_collections => null)` means "all" and therefore always errors, always pass collection names.
- **Query vectors must come from the same model as the collection**: 384-dim collections = all-MiniLM-L6-v2 (local); `meeting-transcripts` = OpenAI `text-embedding-ada-002` (1536). Only the start of each chunk influences its MiniLM embedding (the model truncates long input); this is existing behavior.
- **MCP server security rules**: auth is mandatory and fails closed (no `MCP_AUTH_TOKEN`, no start); unauthorized responses are 404, never 401; never log URLs/query strings/headers, query text or document content; compare secrets with `safeEqual`; tools are read-only (PostgREST GET and `search_memory*` RPCs only).
- **Tests**: `node:test` via tsx. Integration tests start real PostgreSQL+pgvector and PostgREST (`test/helpers/stack.ts`); GitHub and OpenAI are fakes.

## Environment

Copy `.env.example` to `.env`.

Pipeline (`pnpm sync`, `pnpm episode`): `DEEPGRAM_API_KEY`, `GITHUB_TOKEN`, `GITHUB_OWNER`, `GITHUB_REPO`, `SUPABASE_URL`, `SUPABASE_SECRET_KEY`. Optional: `GITHUB_BRANCH`, `TRANSCRIPT_BASE_PATH`, `GITHUB_API_URL`.

Vector sync (`pnpm sync:vectors`): the pipeline variables above plus `MEMORY_DB_URL`, `MEMORY_DB_SERVICE_ROLE_KEY`.

MCP server (`pnpm mcp` / `pnpm mcp:start`): `MEMORY_DB_URL`, `MEMORY_DB_SERVICE_ROLE_KEY`, `MCP_AUTH_TOKEN`. Optional: `OPENAI_API_KEY` (semantic search over `meeting-transcripts`), `PORT`. It does not need any pipeline variable.
