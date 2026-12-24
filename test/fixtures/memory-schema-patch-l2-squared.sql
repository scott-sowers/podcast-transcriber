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
