-- Rollback for engine-queue/sql/006_timeout.sql - reverts the jobs.status check
-- constraint to the pre-timeout set. Run in the Supabase SQL editor.
-- NOTE: fails if any rows still have status='timeout'; update those rows first.

alter table public.jobs drop constraint if exists jobs_status_check;
alter table public.jobs
  add constraint jobs_status_check
  check (status in ('queued', 'running', 'done', 'needs_you', 'error', 'approved', 'pushed'));
