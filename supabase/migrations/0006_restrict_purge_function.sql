-- Only the server may call the clean-up function from 0005. That migration revoked EXECUTE from PUBLIC, but Supabase's
-- default privileges also grant it to anon and authenticated by name. Row-level security already stopped those roles from
-- changing anything through it; this removes the access itself. Safe to run more than once.
-- The role checks let this run on a plain PostgreSQL too, where these roles don't exist.
do $$
declare
  r text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke execute on function public.purge_old_event_payloads(int) from %I', r);
    end if;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function public.purge_old_event_payloads(int) to service_role;
  end if;
end;
$$;
