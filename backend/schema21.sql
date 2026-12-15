-- Schema 21: send check-ins from the customer's own email address (Growth, Pro, Enterprise).
-- Paste into Supabase > SQL Editor > Run.
-- The email password is stored ENCRYPTED (by the save-smtp function). Nobody can read this table from the app.

create table if not exists public.smtp_creds (
  owner uuid primary key references auth.users(id) on delete cascade,
  host text not null,
  port int not null default 465,
  username text not null,
  from_email text not null,
  from_name text,
  pass_enc text not null,
  verify_req timestamptz,          -- set when saved; the worker checks the connection, then clears it
  verified boolean not null default false,
  verify_msg text,
  updated_at timestamptz not null default now()
);
alter table public.smtp_creds enable row level security;
revoke all on public.smtp_creds from anon, authenticated;

-- What the app may see: everything except the password.
create or replace function public.smtp_status() returns json
language sql security definer set search_path = public as $$
  select json_build_object(
    'host', host, 'port', port, 'username', username, 'from_email', from_email, 'from_name', from_name,
    'verified', verified, 'msg', verify_msg, 'pending', verify_req is not null)
  from public.smtp_creds where owner = auth.uid();
$$;
revoke all on function public.smtp_status() from public, anon;
grant execute on function public.smtp_status() to authenticated;
