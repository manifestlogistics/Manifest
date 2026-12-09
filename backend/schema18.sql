-- Schema 18: public status page. The worker writes a "last ran" time each run; the status page reads it.
create table if not exists public.system_status (
  key    text primary key,
  ts     timestamptz not null default now(),
  errors int not null default 0
);
alter table public.system_status enable row level security;
-- no policies on purpose: only the worker (server key) writes; the public reads through the function below.

create or replace function public.public_status()
returns jsonb
language sql
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'now', now(),
    'worker', (select ts from public.system_status where key = 'worker'),
    'worker_errors', (select errors from public.system_status where key = 'worker'));
$$;
revoke all on function public.public_status() from public;
grant execute on function public.public_status() to anon, authenticated;

notify pgrst, 'reload schema';
