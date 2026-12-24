-- Minimal stand-ins for the roles and schemas a Supabase-style PostgREST deployment provides.
create role authenticator login noinherit password 'authenticator';
create role anon nologin noinherit;
create role authenticated nologin noinherit;
create role service_role nologin noinherit bypassrls;
grant anon, authenticated, service_role to authenticator;
grant usage on schema public to anon, authenticated, service_role;

-- Supabase installs these default privileges for objects created by `postgres` in `public`.
-- The memory schema revokes them for anon/authenticated afterwards but never grants
-- `memory_where_sql` to service_role explicitly, so search_memory's metadata filters rely on them.
alter default privileges for role postgres in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges for role postgres in schema public grant all on functions to anon, authenticated, service_role;
alter default privileges for role postgres in schema public grant all on sequences to anon, authenticated, service_role;
