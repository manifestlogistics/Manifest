-- Schema 14: remembers which mails the worker has already handled,
-- so a reply is never lost if someone opens it in the mailbox first.
create table if not exists public.processed_mail (
  message_id text primary key,
  created_at timestamptz not null default now()
);
alter table public.processed_mail enable row level security;
-- no policies on purpose: only the server-side worker key can use this table.
