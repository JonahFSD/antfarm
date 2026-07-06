-- Antfarm engine queue - allow the 'timeout' job status
-- The poller marks a spec/forge/audit dispatch 'timeout' (distinct from 'error')
-- when its generous backstop SIGTERM-kills a genuinely hung run, so items already
-- committed to branches are preserved rather than looking like a hard failure.
-- Run in the SQL editor of the antfarm Supabase project.
-- Rollback: engine-queue/sql/006_timeout_rollback.sql

alter table public.jobs drop constraint if exists jobs_status_check;
alter table public.jobs
  add constraint jobs_status_check
  check (status in ('queued', 'running', 'done', 'needs_you', 'error', 'approved', 'pushed', 'timeout'));
