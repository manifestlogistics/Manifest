-- Schema 19: WhatsApp. Incoming messages land in wa_inbox (written by the webhook), and every WhatsApp check-in we send is
-- remembered in wa_sent so a plain text reply can be matched to the right shipment by phone number.
create table if not exists public.wa_inbox (
  id         uuid primary key default gen_random_uuid(),
  wamid      text not null unique,
  phone      text not null,
  kind       text not null default 'text',
  body       text not null default '',
  payload    text not null default '',
  media_id   text not null default '',
  mime       text not null default '',
  sent_at    timestamptz,
  created_at timestamptz not null default now(),
  handled_at timestamptz
);
create index if not exists wa_inbox_open on public.wa_inbox (created_at) where handled_at is null;
alter table public.wa_inbox enable row level security;

create table if not exists public.wa_sent (
  id          uuid primary key default gen_random_uuid(),
  owner       uuid not null,
  shipment_id uuid not null references public.shipments(id) on delete cascade,
  phone       text not null,
  wamid       text not null default '',
  created_at  timestamptz not null default now()
);
create index if not exists wa_sent_phone on public.wa_sent (phone, created_at desc);
alter table public.wa_sent enable row level security;
-- no policies on purpose: only the webhook and the worker (server key) touch these tables.
notify pgrst, 'reload schema';
