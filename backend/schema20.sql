-- Schema 20: status history, customer tracking timeline, safe flag updates. Paste into Supabase > SQL Editor > Run.

-- 1. Every status change is remembered with its time (used by the customer tracking timeline).
alter table public.shipments add column if not exists status_log jsonb not null default '[]'::jsonb;

create or replace function public.log_status() returns trigger
language plpgsql as $$
begin
  if tg_op = 'INSERT' then
    new.status_log := jsonb_build_array(jsonb_build_object('s', new.status, 't', coalesce(new.created_at, now())));
  elsif new.status is distinct from old.status then
    new.status_log := coalesce(old.status_log, '[]'::jsonb) || jsonb_build_object('s', new.status, 't', now());
  else
    new.status_log := old.status_log;
  end if;
  return new;
end $$;
drop trigger if exists shipments_log_status on public.shipments;
create trigger shipments_log_status before insert or update on public.shipments
  for each row execute function public.log_status();

-- existing shipments start with their current status
update public.shipments set status_log = jsonb_build_array(jsonb_build_object('s', status, 't', coalesce(last_reply, created_at)))
  where status_log = '[]'::jsonb;

-- 2. The worker sets or clears small flags (needs review, unresponsive carrier) without overwriting what you saved.
create or replace function public.ship_flag(sid uuid, patch jsonb) returns void
language sql security definer set search_path = public as $$
  update public.shipments
     set data = (coalesce(data, '{}'::jsonb) || patch)
                - coalesce((select array_agg(k) from jsonb_each(patch) as e(k, v) where v = 'null'::jsonb), '{}'::text[])
   where id = sid;
$$;
revoke all on function public.ship_flag(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.ship_flag(uuid, jsonb) to service_role;

-- 3. Customer tracking page: only fields meant for the customer. Internal notes and messages are never included.
create or replace function public.get_tracking(t text) returns json
language sql security definer set search_path = public as $$
  select json_build_object(
    'ref', s.ref, 'origin', s.origin, 'destination', s.destination,
    'eta', s.eta, 'status', s.status, 'last_reply', s.last_reply,
    'business', p.business_name,
    'logo', nullif(p.settings->'settings'->>'logo', ''),
    'contact_email', nullif(p.settings->'settings'->'alertEmails'->>0, ''),
    'contact_wa', nullif(regexp_replace(coalesce(p.settings->'settings'->>'wa', ''), '[^0-9]', '', 'g'), ''),
    'note', nullif(s.data->>'pubNote', ''),
    'pub_eta', nullif(s.data->>'pubEta', ''),
    'created', s.created_at,
    'log', s.status_log)
  from shipments s join profiles p on p.id = s.owner
  where s.token = t and s.archived = false
$$;
revoke all on function public.get_tracking(text) from public;
grant execute on function public.get_tracking(text) to anon, authenticated;
