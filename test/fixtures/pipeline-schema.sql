-- Reconstruction of public.podcast_transcripts from the columns the pipeline reads and writes.
-- The "chroma_*" sync-state columns keep their historical names; they now record vector sync state.
create table public.podcast_transcripts (
  id bigint generated always as identity primary key,
  key text not null unique,
  episode_id text not null,
  title text not null,
  audio_url text not null,
  podcast_slug text not null,
  source_feed text not null,
  transcript_path text not null,
  published_at timestamptz,
  episode_link text,
  transcribed_at timestamptz not null,
  content_hash text not null,
  deepgram_model text,
  deepgram_language text,
  deepgram_duration_seconds double precision,
  deepgram_raw jsonb,
  chroma_collection text,
  chroma_document_id text,
  chroma_synced_at timestamptz,
  chroma_last_content_hash text,
  chroma_sync_error text,
  unique (podcast_slug, episode_id)
);
grant select, insert, update, delete on public.podcast_transcripts to service_role;
