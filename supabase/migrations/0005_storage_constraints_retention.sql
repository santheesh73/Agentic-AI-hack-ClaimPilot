-- Audit F-020, F-021, F-036. Safe to run more than once.

-- F-020: the bucket used to be a manual setup step, with its privacy unchecked. Forced private even if it
-- already exists. No storage.objects policies are created on purpose: with RLS on and no policy, only the
-- server's service-role key can read or write files.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('documents', 'documents', false, 15728640, array['application/pdf'])
on conflict (id) do update
  set public = false, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;

-- F-036: only values the code uses. NOT VALID applies the rule to new and changed rows without failing on old ones.
alter table cases drop constraint if exists cases_state_check;
alter table cases add constraint cases_state_check check (state in (
  'INTAKE','EXTRACT','RETRIEVE','ASSESS','AWAITING_USER','DECIDE','DONT_APPEAL','ROUTE',
  'DRAFT','VERIFY','REDTEAM','AWAITING_APPROVAL','APPROVED','ERROR')) not valid;
alter table cases drop constraint if exists cases_verdict_check;
alter table cases add constraint cases_verdict_check check (verdict in ('STRONG','ARGUABLE','WEAK')) not valid;
alter table evidence drop constraint if exists evidence_source_check;
alter table evidence add constraint evidence_source_check check (source in ('assess','redteam')) not valid;
alter table followups drop constraint if exists followups_status_check;
alter table followups add constraint followups_status_check check (status in ('pending','fired','done')) not valid;

create index if not exists cases_owner_idx on cases (owner_id);
create index if not exists documents_case_idx on documents (case_id);
create index if not exists drafts_case_idx on drafts (case_id, version);
create index if not exists followups_case_idx on followups (case_id, due_on);

-- F-036: the Ombudsman periods are calendar months, as lib/agent/deadlines.ts computes them, not 30 or 365 days.
-- tests/regulations.test.ts checks that this table and the code agree.
alter table regulations add column if not exists clock_months int;
update regulations set clock_days = null, clock_months = 1 where id = 'OMB_ELIGIBLE';
update regulations set clock_days = null, clock_months = 12 where id = 'OMB_1YEAR';

-- F-021: clears stored model inputs/outputs (they contain patient data) from events older than p_days, and
-- drops expired rate-limit counters. The trace line, timing and token counts stay. Nothing schedules this: run
-- `select purge_old_event_payloads(30);` by hand or from a scheduler.
create or replace function purge_old_event_payloads(p_days int default 30)
returns bigint
language plpgsql
set search_path = public
as $$
declare
  n bigint;
begin
  if p_days is null or p_days < 1 then
    raise exception 'p_days must be at least 1';
  end if;
  update agent_events set input = null, output = null
  where created_at < now() - make_interval(days => p_days) and (input is not null or output is not null);
  get diagnostics n = row_count;
  delete from rate_limits where window_start < now() - interval '2 days';
  return n;
end;
$$;
revoke all on function purge_old_event_payloads(int) from public;
