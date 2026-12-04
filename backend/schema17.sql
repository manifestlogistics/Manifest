-- Schema 17: simple private visit counter for the main page.
-- Nobody can read it from the website. You read the numbers in Supabase (Table Editor > visit_stats).
create table if not exists public.page_views (
  id         bigint generated always as identity primary key,
  day        date not null default (now() at time zone 'utc')::date,
  page       text not null default 'home',
  src        text not null default 'site',
  visitor    text not null,
  created_at timestamptz not null default now(),
  unique (day, page, src, visitor)
);
alter table public.page_views enable row level security;
-- no policies on purpose: only the function below can write, and only you can read.

create or replace function public.hit(p_src text default 'site', p_visitor text default null, p_page text default 'home')
returns void
language plpgsql
security definer
set search_path = public
as $$
declare s text := left(coalesce(nullif(lower(btrim(p_src)), ''), 'site'), 30);
        v text := left(coalesce(nullif(btrim(p_visitor), ''), ''), 40);
        pg text := left(coalesce(nullif(lower(btrim(p_page)), ''), 'home'), 30);
begin
  if v = '' or v !~ '^[A-Za-z0-9_-]{8,40}$' then return; end if;
  insert into public.page_views (page, src, visitor) values (pg, s, v) on conflict do nothing;
end;
$$;
revoke all on function public.hit(text, text, text) from public;
grant execute on function public.hit(text, text, text) to anon, authenticated;

-- What you look at: people per day and per link source. "people" counts each visitor once per day.
create or replace view public.visit_stats as
  select day, page, src, count(*) as people from public.page_views group by day, page, src order by day desc, people desc;
revoke all on public.visit_stats from public, anon, authenticated;

notify pgrst, 'reload schema';
