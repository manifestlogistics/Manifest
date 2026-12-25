-- Manifest schema 23: Email Digest (forwarded follow-up emails -> prioritized digest linked to shipments).
-- Run once in the Supabase SQL editor. Safe to run again.
-- Note: like every other Manifest table, the workspace key is the column "owner" (the workspace owner's user id).
-- It plays the role of "workspace_id" and works with the same ws_role() access rules as shipments.

alter table public.profiles add column if not exists digest_slug text;
alter table public.profiles add column if not exists digest_on boolean not null default true;
create unique index if not exists profiles_digest_slug_key on public.profiles (digest_slug) where digest_slug is not null;

/* inbound_emails: one row per forwarded email */
create table if not exists public.inbound_emails (
  id uuid primary key default gen_random_uuid(),
  owner uuid not null references auth.users(id) on delete cascade,
  shipment_id uuid references public.shipments(id) on delete set null,
  thread_key text not null default '',
  message_id text not null default '',
  sender text not null default '',
  sender_role_guess text not null default 'unknown' check (sender_role_guess in ('client','customs','carrier','finance','unknown')),
  subject text not null default '',
  snippet text not null default '',
  body text not null default '',
  intent text not null default 'other' check (intent in ('status_check','doc_request','billing_dispute','delay_notice','other')),
  urgency text not null default 'normal' check (urgency in ('high','normal','low')),
  refs jsonb not null default '[]'::jsonb,
  match_how text not null default 'none',
  candidates jsonb not null default '[]'::jsonb,
  state text not null default 'new' check (state in ('new','answered','dismissed')),
  received_at timestamptz not null default now(),
  raw_ref text not null default '',
  created_at timestamptz not null default now()
);
create unique index if not exists inbound_emails_msg_key on public.inbound_emails (owner, message_id) where message_id <> '';
create index if not exists inbound_emails_owner_time on public.inbound_emails (owner, received_at desc);
create index if not exists inbound_emails_thread on public.inbound_emails (owner, thread_key);

/* email_drafts: reply drafts. Never sent by Manifest. */
create table if not exists public.email_drafts (
  id uuid primary key default gen_random_uuid(),
  owner uuid not null references auth.users(id) on delete cascade,
  inbound_email_id uuid not null references public.inbound_emails(id) on delete cascade,
  shipment_id uuid references public.shipments(id) on delete set null,
  body text not null default '',
  confidence_flags jsonb not null default '{}'::jsonb,
  status text not null default 'draft' check (status in ('draft','approved','copied')),
  approved_at timestamptz,
  created_at timestamptz not null default now()
);
create unique index if not exists email_drafts_one_per_mail on public.email_drafts (inbound_email_id);

/* email_digests: one row per digest run */
create table if not exists public.email_digests (
  id uuid primary key default gen_random_uuid(),
  owner uuid not null references auth.users(id) on delete cascade,
  period_start timestamptz not null,
  period_end timestamptz not null,
  status text not null default 'ready' check (status in ('draft','ready','sent')),
  summary_json jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists email_digests_owner_time on public.email_digests (owner, period_end desc);

do $$
declare t text;
begin
  foreach t in array array['inbound_emails','email_drafts','email_digests'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists "ws read %s" on public.%I', t, t);
    execute format('drop policy if exists "ws insert %s" on public.%I', t, t);
    execute format('drop policy if exists "ws update %s" on public.%I', t, t);
    execute format('drop policy if exists "ws delete %s" on public.%I', t, t);
    execute format('create policy "ws read %s" on public.%I for select to authenticated using (ws_role(owner) is not null)', t, t);
    execute format('create policy "ws insert %s" on public.%I for insert to authenticated with check (ws_role(owner) in (''owner'',''admin'',''operator''))', t, t);
    execute format('create policy "ws update %s" on public.%I for update to authenticated using (ws_role(owner) in (''owner'',''admin'',''operator'')) with check (ws_role(owner) in (''owner'',''admin'',''operator''))', t, t);
    execute format('create policy "ws delete %s" on public.%I for delete to authenticated using (ws_role(owner) in (''owner'',''admin''))', t, t);
  end loop;
end $$;

/* The forwarding address is made once per workspace. The part after "digest+" is random, so it cannot be guessed. */
create or replace function public.digest_setup() returns text
language plpgsql security definer set search_path = public as $$
declare s text;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  select digest_slug into s from profiles where id = auth.uid();
  if s is null then
    s := substr(replace(gen_random_uuid()::text, '-', ''), 1, 10);
    update profiles set digest_slug = s where id = auth.uid();
  end if;
  return s;
end $$;
revoke all on function public.digest_setup() from public, anon;
grant execute on function public.digest_setup() to authenticated;

/* Turn forwarding on or off (pause). Owner/admin only. */
create or replace function public.digest_pause(p boolean) returns void
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  update profiles set digest_on = not p where id = auth.uid();
end $$;
revoke all on function public.digest_pause(boolean) from public, anon;
grant execute on function public.digest_pause(boolean) to authenticated;

notify pgrst, 'reload schema';
