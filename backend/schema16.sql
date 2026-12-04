-- Schema 16: launch email. Adds an unsubscribe link and "already emailed" tracking to the subscriber list.
alter table public.subscribers add column if not exists unsub_token uuid not null default gen_random_uuid();
alter table public.subscribers add column if not exists launch_sent_at timestamptz;
alter table public.subscribers add column if not exists unsubscribed_at timestamptz;
create unique index if not exists subscribers_unsub_token_idx on public.subscribers (unsub_token);

-- Called by the unsubscribe page. The long random token in the email link is the proof it is the right person.
create or replace function public.unsubscribe(p_token uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.subscribers set unsubscribed_at = coalesce(unsubscribed_at, now()) where unsub_token = p_token;
  return jsonb_build_object('ok', found);
end;
$$;
revoke all on function public.unsubscribe(uuid) from public;
grant execute on function public.unsubscribe(uuid) to anon, authenticated;

notify pgrst, 'reload schema';
