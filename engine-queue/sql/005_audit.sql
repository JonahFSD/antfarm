-- Antfarm engine queue — audit job kind (read-only repo auditor)
-- Extends the jobs.kind check constraint to allow the 'audit' kind so the MCP
-- dispatch_audit tool and the poller's nightly sweep can enqueue read-only
-- auditor runs. No columns change — audits reuse repo/task/result_summary.
-- Run in the SQL editor of the antfarm Supabase project.
-- Rollback: engine-queue/sql/005_audit_rollback.sql

alter table public.jobs drop constraint if exists jobs_kind_check;
alter table public.jobs
  add constraint jobs_kind_check
  check (kind in ('forge', 'spec', 'delegate', 'chat', 'audit'));
