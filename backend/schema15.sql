-- Schema 15: pre-launch email list.
-- People subscribe on the main page; each address is saved once. Nobody can read the list from the website:
-- you read it yourself in Supabase (Table Editor > subscribers).
create table if not exists public.subscribers (
  id         bigint generated always as identity primary key,
  email      text not null unique,
  source     text,
  created_at timestamptz not null default now()
);
alter table public.subscribers enable row level security;
-- no policies on purpose: the table cannot be read or written directly, only through the function below.

create or replace function public.subscribe(p_email text, p_source text default 'site')
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare e text := lower(btrim(coalesce(p_email, '')));
begin
  if length(e) < 5 or length(e) > 254 or e !~ '^[^@[:space:],;<>"]+@[^@[:space:],;<>"]+\.[^@[:space:],;<>"]{2,}$' then
    return jsonb_build_object('ok', false, 'error', 'invalid');
  end if;
  insert into public.subscribers (email, source) values (e, left(coalesce(nullif(btrim(p_source), ''), 'site'), 40))
  on conflict (email) do nothing;
  return jsonb_build_object('ok', true);
end;
$$;

revoke all on function public.subscribe(text, text) from public;
grant execute on function public.subscribe(text, text) to anon, authenticated;
