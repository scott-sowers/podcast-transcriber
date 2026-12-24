-- memory schema (vector store for podcast transcripts and other collections), pgvector + PostgREST
create schema if not exists extensions;
create extension if not exists vector with schema extensions;
create extension if not exists pg_trgm with schema extensions;

create table if not exists public.memory_collections (
  name                  text primary key,
  chroma_collection_id  text,
  dimension             integer not null check (dimension in (384, 1536)),
  distance_metric       text not null check (distance_metric in ('cosine', 'l2', 'ip')),
  embedding_provider    text,
  embedding_model       text,
  normalized            boolean,
  chroma_metadata       jsonb,
  chroma_configuration  jsonb,
  notes                 text,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now()
);

create table if not exists public.memory_chunks (
  id              bigint generated always as identity primary key,
  collection      text not null references public.memory_collections(name) on update cascade,
  chroma_id       text not null,
  document        text,
  metadata        jsonb not null default '{}'::jsonb,
  embedding_384   extensions.vector(384),
  embedding_1536  extensions.vector(1536),
  source_created_at timestamptz,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  constraint memory_chunks_collection_chroma_id_key unique (collection, chroma_id),
  constraint memory_chunks_one_embedding check (num_nonnulls(embedding_384, embedding_1536) = 1)
);

create index if not exists memory_chunks_collection_idx on public.memory_chunks (collection);
create index if not exists memory_chunks_metadata_gin on public.memory_chunks using gin (metadata jsonb_path_ops);
create index if not exists memory_chunks_fts_gin on public.memory_chunks using gin (to_tsvector('english', coalesce(document, '')));
create index if not exists memory_chunks_emb384_cosine_hnsw on public.memory_chunks using hnsw (embedding_384 extensions.vector_cosine_ops) where embedding_384 is not null;
create index if not exists memory_chunks_emb384_l2_hnsw on public.memory_chunks using hnsw (embedding_384 extensions.vector_l2_ops) where embedding_384 is not null;
create index if not exists memory_chunks_emb1536_cosine_hnsw on public.memory_chunks using hnsw (embedding_1536 extensions.vector_cosine_ops) where embedding_1536 is not null;

-- updated_at maintenance
create or replace function public.memory_touch_updated_at() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.updated_at := now();
  return new;
end $$;
drop trigger if exists memory_chunks_touch on public.memory_chunks;
create trigger memory_chunks_touch before update on public.memory_chunks
  for each row execute function public.memory_touch_updated_at();
drop trigger if exists memory_collections_touch on public.memory_collections;
create trigger memory_collections_touch before update on public.memory_collections
  for each row execute function public.memory_touch_updated_at();

-- Chroma-style metadata filter -> SQL predicate on alias.metadata
-- Supports: equality ({"k": v}), {"k": {"$eq|$ne|$gt|$gte|$lt|$lte": v}}, {"$in|$nin": [...]},
-- {"$and": [...]}, {"$or": [...]}, {"$contains"|"$not_contains": "substr"} (document filter ignored here).
create or replace function public.memory_where_sql(f jsonb, alias text default 'c') returns text
language plpgsql immutable set search_path = '' as $$
declare
  k text; v jsonb; op text; ov jsonb; parts text[] := '{}'; sub text; col text; cast_t text; items text[];
begin
  if f is null or f = 'null'::jsonb or f = '{}'::jsonb then return 'true'; end if;
  if jsonb_typeof(f) <> 'object' then raise exception 'metadata filter must be an object'; end if;
  col := format('%I.metadata', alias);
  for k, v in select * from jsonb_each(f) loop
    if k in ('$and', '$or') then
      if jsonb_typeof(v) <> 'array' then raise exception '% must be an array', k; end if;
      select array_agg('(' || public.memory_where_sql(e, alias) || ')') into items from jsonb_array_elements(v) e;
      parts := parts || ('(' || array_to_string(items, case when k = '$and' then ' and ' else ' or ' end) || ')');
    elsif left(k, 1) = '$' then
      raise exception 'unsupported top-level operator %', k;
    elsif jsonb_typeof(v) = 'object' then
      for op, ov in select * from jsonb_each(v) loop
        if op in ('$in', '$nin') then
          if jsonb_typeof(ov) <> 'array' then raise exception '% must be an array', op; end if;
          sub := format('%L = any (select jsonb_array_elements_text(%L::jsonb))', col || '->' || quote_literal(k), ov::text);
          -- compare as jsonb text for numbers/bools too
          sub := format('(%s -> %L) in (select * from jsonb_array_elements(%L::jsonb))', col, k, ov::text);
          parts := parts || (case when op = '$in' then sub else format('(not coalesce(%s, false))', sub) end);
        elsif op in ('$eq', '$ne') then
          sub := format('(%s -> %L) = %L::jsonb', col, k, ov::text);
          parts := parts || (case when op = '$eq' then sub else format('(not coalesce(%s, false))', sub) end);
        elsif op in ('$gt', '$gte', '$lt', '$lte') then
          if jsonb_typeof(ov) = 'number' then
            sub := format('case when jsonb_typeof(%s -> %L) = ''number'' then (%s ->> %L)::numeric %s %L::numeric end',
              col, k, col, k, case op when '$gt' then '>' when '$gte' then '>=' when '$lt' then '<' else '<=' end, ov#>>'{}');
          else
            sub := format('(%s ->> %L) %s %L', col, k, case op when '$gt' then '>' when '$gte' then '>=' when '$lt' then '<' else '<=' end, ov#>>'{}');
          end if;
          parts := parts || ('(' || sub || ')');
        elsif op in ('$contains', '$not_contains') then
          raise exception 'document operators belong in document_contains, not metadata filter';
        else
          raise exception 'unsupported operator %', op;
        end if;
      end loop;
    else
      parts := parts || format('(%s -> %L) = %L::jsonb', col, k, v::text);
    end if;
  end loop;
  if coalesce(array_length(parts, 1), 0) = 0 then return 'true'; end if;
  return array_to_string(parts, ' and ');
end $$;

-- Semantic search across one or more collections (which must share a dimension).
create or replace function public.search_memory(
  query_embedding     text,
  match_collections   text[] default null,
  metadata_filter     jsonb default null,
  match_count         integer default 10,
  distance_metric     text default null,
  document_contains   text default null,
  document_query      text default null
) returns table (
  collection text,
  chroma_id  text,
  document   text,
  metadata   jsonb,
  distance   double precision,
  similarity double precision
)
language plpgsql stable security invoker
set search_path = public, extensions, pg_temp
as $$
declare
  q extensions.vector := query_embedding::extensions.vector;
  qdim integer := extensions.vector_dims(q);
  cols text[];
  dims integer[];
  metrics text[];
  metric text;
  emb text;
  op text;
  dexpr text;
  pred text := 'true';
  sql text;
begin
  select array_agg(mc.name order by mc.name), array_agg(distinct mc.dimension), array_agg(distinct mc.distance_metric)
    into cols, dims, metrics
  from public.memory_collections mc
  where match_collections is null or mc.name = any(match_collections);
  if cols is null then raise exception 'no matching collections'; end if;
  if match_collections is not null and exists (select 1 from unnest(match_collections) m where not m = any(cols)) then
    raise exception 'unknown collection in %', match_collections;
  end if;
  if array_length(dims, 1) <> 1 then
    raise exception 'collections % mix dimensions %; search one dimension at a time', cols, dims;
  end if;
  if dims[1] <> qdim then
    raise exception 'query embedding has % dimensions but collection(s) % use %', qdim, cols, dims[1];
  end if;
  metric := coalesce(distance_metric, case when array_length(metrics, 1) = 1 then metrics[1] else 'cosine' end);
  if metric not in ('cosine', 'l2', 'ip') then raise exception 'bad distance metric %', metric; end if;
  emb := case when qdim = 384 then 'embedding_384' else 'embedding_1536' end;
  op := case metric when 'cosine' then '<=>' when 'l2' then '<->' else '<#>' end;
  -- l2 is reported as squared L2 distance, matching Chroma's l2 space (pgvector <-> is plain Euclidean)
  dexpr := case when metric = 'l2' then format('((c.%I <-> $1) ^ 2)', emb) else format('(c.%I %s $1)', emb, op) end;

  pred := pred || format(' and c.collection = any(%L::text[]) and c.%I is not null', cols, emb);
  if metadata_filter is not null then pred := pred || ' and (' || public.memory_where_sql(metadata_filter, 'c') || ')'; end if;
  if document_contains is not null then pred := pred || format(' and c.document like %L', '%' || replace(replace(replace(document_contains, '\', '\\'), '%', '\%'), '_', '\_') || '%'); end if;
  if document_query is not null then pred := pred || format(' and to_tsvector(''english'', coalesce(c.document, '''')) @@ websearch_to_tsquery(''english'', %L)', document_query); end if;

  sql := format($f$
    select c.collection, c.chroma_id, c.document, c.metadata,
           %s::double precision as distance,
           (1 - (c.%I <=> $1))::double precision as similarity
    from public.memory_chunks c
    where %s
    order by c.%I %s $1
    limit %s $f$, dexpr, emb, pred, emb, op, greatest(1, least(coalesce(match_count, 10), 1000)));
  return query execute sql using q;
end $$;

-- Full-text search (keyword), optionally scoped by collection and metadata.
create or replace function public.search_memory_text(
  document_query    text,
  match_collections text[] default null,
  metadata_filter   jsonb default null,
  match_count       integer default 10
) returns table (collection text, chroma_id text, document text, metadata jsonb, rank real)
language plpgsql stable security invoker
set search_path = public, extensions, pg_temp
as $$
declare pred text := 'true';
begin
  if match_collections is not null then pred := pred || format(' and c.collection = any(%L::text[])', match_collections); end if;
  if metadata_filter is not null then pred := pred || ' and (' || public.memory_where_sql(metadata_filter, 'c') || ')'; end if;
  return query execute format($f$
    select c.collection, c.chroma_id, c.document, c.metadata,
           ts_rank_cd(to_tsvector('english', coalesce(c.document, '')), websearch_to_tsquery('english', %L)) as rank
    from public.memory_chunks c
    where to_tsvector('english', coalesce(c.document, '')) @@ websearch_to_tsquery('english', %L) and %s
    order by rank desc limit %s $f$, document_query, document_query, pred, greatest(1, least(coalesce(match_count, 10), 1000)));
end $$;

create or replace view public.memory_collection_stats with (security_invoker = true) as
  select mc.name, mc.dimension, mc.distance_metric, mc.embedding_model, count(c.id) as chunks, max(c.updated_at) as last_updated
  from public.memory_collections mc left join public.memory_chunks c on c.collection = mc.name
  group by mc.name, mc.dimension, mc.distance_metric, mc.embedding_model;

-- Lock down: RLS on, no anon/authenticated access. service_role bypasses RLS.
alter table public.memory_collections enable row level security;
alter table public.memory_chunks enable row level security;
revoke all on public.memory_collections, public.memory_chunks, public.memory_collection_stats from public, anon, authenticated;
grant select, insert, update, delete on public.memory_collections, public.memory_chunks to service_role;
grant select on public.memory_collection_stats to service_role;
revoke all on function public.search_memory(text, text[], jsonb, integer, text, text, text) from public, anon, authenticated;
revoke all on function public.search_memory_text(text, text[], jsonb, integer) from public, anon, authenticated;
revoke all on function public.memory_where_sql(jsonb, text) from public, anon, authenticated;
revoke all on function public.memory_touch_updated_at() from public, anon, authenticated;
grant execute on function public.search_memory(text, text[], jsonb, integer, text, text, text) to service_role;
grant execute on function public.search_memory_text(text, text[], jsonb, integer) to service_role;
grant usage on schema extensions to service_role, authenticator;

-- keep future objects in public closed to API roles by default
alter default privileges for role postgres in schema public revoke all on tables from anon, authenticated;
alter default privileges for role postgres in schema public revoke execute on functions from anon, authenticated;
alter default privileges for role postgres in schema public revoke all on sequences from anon, authenticated;
