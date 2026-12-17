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

-- ===== Early Access: every account gets Pro free until 1 Jan, and the founders get an email =====
create or replace function public.grant_launch_trial() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if now() < timestamptz '2027-01-01 00:00:00+05' then
    insert into public.billing (owner, plan, trial_ends, trial_used, paid, launch)
    values (new.id, 'pro', timestamptz '2027-01-06 00:00:00+05', true, false, true)
    on conflict (owner) do nothing;
  end if;
  return new;
end $$;
drop trigger if exists launch_trial on auth.users;
create trigger launch_trial after insert on auth.users
for each row execute function public.grant_launch_trial();

insert into public.billing (owner, plan, trial_ends, trial_used, paid, launch)
select u.id, 'pro', timestamptz '2027-01-06 00:00:00+05', true, false, true
from auth.users u where not exists (select 1 from public.billing b where b.owner = u.id);
update public.billing set plan = 'pro', trial_ends = timestamptz '2027-01-06 00:00:00+05', trial_used = true, launch = true, updated_at = now()
where paid = false and now() < timestamptz '2027-01-01 00:00:00+05';

create table if not exists public.founder_invites (
  id bigserial primary key, email text not null, name text, sent_at timestamptz, created_at timestamptz not null default now());
create unique index if not exists founder_invites_email_idx on public.founder_invites (lower(email));
alter table public.founder_invites enable row level security;
insert into public.founder_invites (email) values ('janibrahimpk@gmail.com'), ('Abdulrahman@warehousefn.com'), ('M.awali@portex.net')
on conflict do nothing;
