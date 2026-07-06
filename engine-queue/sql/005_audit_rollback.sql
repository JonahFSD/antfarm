-- Rollback for engine-queue/sql/005_audit.sql — reverts the jobs.kind check
-- constraint to the pre-audit set. Run in the Supabase SQL editor.
-- NOTE: fails if any rows still have kind='audit'; delete those rows first.

alter table public.jobs drop constraint if exists jobs_kind_check;
alter table public.jobs
  add constraint jobs_kind_check
  check (kind in ('forge', 'spec', 'delegate', 'chat'));
