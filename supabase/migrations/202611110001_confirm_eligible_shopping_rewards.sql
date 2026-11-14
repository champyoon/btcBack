-- Manual, single-file installation only. Do NOT bulk-push pending migrations.
-- Independent of 202611090001_coupang_cancellation_safety.sql (NOT approved).
-- No RPC invocation, reward backfill, or cron registration during installation.
begin;
set local lock_timeout='5s';

do $$
begin
  if current_user<>'postgres' then raise exception 'Apply as postgres'; end if;
  if to_regclass('public.shopping_reward_confirmation_runs') is not null
    or exists(select 1 from pg_proc where pronamespace='public'::regnamespace
      and proname='confirm_eligible_shopping_rewards') then
    raise exception 'Confirmation objects already exist; inspect installation instead of overwriting';
  end if;
  perform source_type,merchant,status,confirm_eligible_at,confirmed_at,amount_sats,
    created_at,cancellation_status from public.rewards limit 0;
end;
$$;

-- Successful run totals only; failed transactions are reported by pg_cron.
create table public.shopping_reward_confirmation_runs (
  id uuid primary key default gen_random_uuid(),
  executed_at timestamptz not null,
  confirmed_count bigint not null check(confirmed_count>=0),
  confirmed_sats numeric not null check(confirmed_sats>=0),
  invalid_pending_count bigint not null check(invalid_pending_count>=0)
);
alter table public.shopping_reward_confirmation_runs enable row level security;
revoke all on public.shopping_reward_confirmation_runs from public,anon,authenticated,service_role;
grant select on public.shopping_reward_confirmation_runs to service_role;

create function public.confirm_eligible_shopping_rewards()
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  cutoff timestamptz := now();
  confirmed_count bigint;
  confirmed_sats numeric;
  invalid_count bigint;
  run_id uuid;
begin
  -- Same lock as sync_coupang_rewards; not a provider-sync-success guarantee.
  perform pg_advisory_xact_lock(20261005,1);
  select count(*) into invalid_count from public.rewards r
  where r.source_type='SHOPPING' and r.merchant='COUPANG' and r.status='PENDING'
    and (r.amount_sats is null or r.amount_sats<=0
      or r.confirm_eligible_at is null or not isfinite(r.confirm_eligible_at)
      or r.created_at is null or not isfinite(r.created_at)
      or r.confirm_eligible_at<r.created_at or r.confirmed_at is not null
      or r.cancellation_status='FULL');

  with confirmed as (
    update public.rewards r set status='CONFIRMED',confirmed_at=cutoff
    where r.source_type='SHOPPING' and r.merchant='COUPANG' and r.status='PENDING'
      and r.confirm_eligible_at<=cutoff and isfinite(r.confirm_eligible_at)
      and r.created_at is not null and isfinite(r.created_at)
      and r.confirm_eligible_at>=r.created_at and r.amount_sats>0
      and r.confirmed_at is null and r.cancellation_status is distinct from 'FULL'
    returning r.amount_sats
  ) select count(*),coalesce(sum(amount_sats),0) into confirmed_count,confirmed_sats from confirmed;

  insert into public.shopping_reward_confirmation_runs(executed_at,confirmed_count,confirmed_sats,invalid_pending_count)
    values(cutoff,confirmed_count,confirmed_sats,invalid_count) returning id into run_id;
  -- Sats are text in JSON to avoid JavaScript integer precision loss.
  return jsonb_build_object('success',true,'run_id',run_id,'executed_at',cutoff,
    'confirmed_count',confirmed_count,'confirmed_sats',confirmed_sats::text,
    'invalid_pending_count',invalid_count);
end;
$$;
alter function public.confirm_eligible_shopping_rewards() owner to postgres;
revoke all on function public.confirm_eligible_shopping_rewards() from public,anon,authenticated,service_role;
grant execute on function public.confirm_eligible_shopping_rewards() to service_role;
notify pgrst,'reload schema';
commit;
