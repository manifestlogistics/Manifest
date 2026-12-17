-- Launch offer. Run once in Supabase: SQL Editor -> paste -> Run.
-- Before 1 Jan 2027 (12am Pakistan time), Growth or Pro is free with no card.
-- Payment starts 1 Jan. Grace week: access stays until the end of 5 Jan.
-- After that an unpaid account sees a "bill due" screen. Nothing is ever deleted.

alter table public.billing add column if not exists launch boolean not null default false;

create or replace function public.start_trial(p text) returns timestamptz
language plpgsql security definer set search_path = public as $$
declare
  bill_day timestamptz := timestamptz '2027-01-01 00:00:00+05';
  grace_end timestamptz := timestamptz '2027-01-06 00:00:00+05';
  e timestamptz; early boolean := now() < bill_day;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  if p not in ('growth','pro') then raise exception 'bad plan'; end if;
  if exists (select 1 from billing where owner = auth.uid() and paid) then raise exception 'trial_used'; end if;
  if not early and exists (select 1 from billing where owner = auth.uid() and trial_used) then raise exception 'trial_used'; end if;
  e := case when early then grace_end else now() + interval '3 days' end;
  insert into billing (owner, plan, trial_ends, trial_used, paid, launch) values (auth.uid(), p, e, true, false, early)
  on conflict (owner) do update set plan = p, trial_ends = e, trial_used = true, paid = false, launch = early, updated_at = now();
  return e;
end $$;
revoke all on function public.start_trial(text) from public, anon;
grant execute on function public.start_trial(text) to authenticated;

create or replace function public.choose_starter() returns void
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  update billing set plan = 'starter', trial_ends = null, launch = false, updated_at = now()
  where owner = auth.uid() and paid = false;
end $$;
revoke all on function public.choose_starter() from public, anon;
grant execute on function public.choose_starter() to authenticated;
