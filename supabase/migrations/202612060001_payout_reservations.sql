-- Install this file ONLY after review. Never bulk-push pending migrations.
-- No payment implementation, existing reward writes, or activation on install.
begin;
set local lock_timeout='5s';

do $$
declare required record;
begin
  if current_user<>'postgres' then raise exception 'Apply as postgres'; end if;
  for required in select * from (values
    ('profiles','id','uuid'),('rewards','id','uuid'),('rewards','user_id','uuid'),
    ('rewards','created_at','timestamp with time zone'),
    ('rewards','confirmed_at','timestamp with time zone')) v(tbl,col,typ) loop
    if not exists(select 1 from pg_attribute where attrelid=to_regclass('public.'||required.tbl)
      and attname=required.col and not attisdropped and format_type(atttypid,atttypmod)=required.typ) then
      raise exception 'Review live schema: %.%',required.tbl,required.col;
    end if;
  end loop;
  perform member_status from public.profiles limit 0;
  perform amount_sats,status,cancellation_status from public.rewards limit 0;
  if not exists(select 1 from pg_attribute where attrelid='public.rewards'::regclass
    and attname='amount_sats' and atttypid in ('int8'::regtype,'int4'::regtype,'numeric'::regtype)) then
    raise exception 'Unsupported rewards amount_sats type';
  end if;
  if exists(select 1 from public.rewards where amount_sats is not null
    and (amount_sats::text in ('NaN','Infinity','-Infinity') or amount_sats<>trunc(amount_sats)
      or abs(amount_sats::numeric)>9223372036854775807)) then
    raise exception 'Review nonintegral or out-of-range reward amounts';
  end if;
  if exists(select 1 from public.rewards where status::text='PAID') then
    raise exception 'Legacy PAID rewards require reconciliation before installation';
  end if;
  if exists(select 1 from pg_proc where pronamespace='public'::regnamespace
    and proname in ('payout_member','payout_balance_for_user','get_payout_balance',
      'reserve_payout','cancel_reserved_payout')) then
    raise exception 'Payout function name collision; review instead of replacing';
  end if;
end;
$$;

create table public.payout_policy (
  singleton boolean primary key default true check(singleton),
  reservations_enabled boolean not null default false,
  history_reviewed_at timestamptz,
  minimum_sats bigint not null default 1000 check(minimum_sats>0),
  max_active_requests integer not null default 3 check(max_active_requests between 1 and 100),
  max_requests_per_24h integer not null default 10 check(max_requests_per_24h between 1 and 1000),
  check(not reservations_enabled or history_reviewed_at is not null)
);
insert into public.payout_policy(singleton) values(true);

create table public.payouts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete restrict,
  amount_sats bigint not null check(amount_sats>0),
  status text not null default 'RESERVED' check(status in ('RESERVED','SENDING','SUCCEEDED','FAILED','CANCELLED','UNKNOWN')),
  idempotency_key uuid not null,
  request_fingerprint text not null check(request_fingerprint ~ '^[0-9a-f]{64}$'),
  lightning_address text not null check(length(lightning_address) between 3 and 254),
  invoice text check(invoice is null or length(invoice) between 1 and 8192),
  payment_hash text unique check(payment_hash is null or payment_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  completed_at timestamptz,
  unique(user_id,idempotency_key),
  check((status in ('SUCCEEDED','FAILED','CANCELLED'))=(completed_at is not null))
);
create index payouts_user_created_idx on public.payouts(user_id,created_at desc,id);

create table public.payout_allocations (
  payout_id uuid not null references public.payouts(id) on delete restrict,
  reward_id uuid not null references public.rewards(id) on delete restrict,
  allocated_sats bigint not null check(allocated_sats>0),
  primary key(payout_id,reward_id)
);
create index payout_allocations_reward_idx on public.payout_allocations(reward_id);

create table public.payout_attempts (
  id uuid primary key default gen_random_uuid(),
  payout_id uuid not null references public.payouts(id) on delete restrict,
  nwc_request_event_id text unique check(nwc_request_event_id is null or nwc_request_event_id ~ '^[0-9a-f]{64}$'),
  payment_hash text check(payment_hash is null or payment_hash ~ '^[0-9a-f]{64}$'),
  status text not null check(status in ('PREPARED','SENDING','SUCCEEDED','FAILED','UNKNOWN')),
  fee_paid_msats bigint check(fee_paid_msats>=0),
  error_code text check(error_code is null or error_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index payout_attempts_payout_idx on public.payout_attempts(payout_id,created_at);
create unique index payout_attempts_unresolved_idx on public.payout_attempts(payout_id)
  where status in ('PREPARED','SENDING','UNKNOWN');
-- A payment hash identifies a payout, not an attempt: recovery may retain the
-- same hash across attempts. No attempt creation/execution API exists in Phase 1.

alter table public.payout_policy enable row level security;
alter table public.payouts enable row level security;
alter table public.payout_allocations enable row level security;
alter table public.payout_attempts enable row level security;
revoke all on public.payout_policy,public.payouts,public.payout_allocations,public.payout_attempts
  from public,anon,authenticated,service_role;
grant select on public.payout_policy,public.payouts,public.payout_allocations,public.payout_attempts to service_role;
grant select(id,user_id,amount_sats,status,created_at,updated_at,completed_at) on public.payouts to authenticated;
create policy payout_self_read on public.payouts for select to authenticated
  using(user_id=(select auth.uid()) and exists(select 1 from public.profiles p
    where p.id=(select auth.uid()) and p.member_status::text='APPROVED'));

create function public.payout_member() returns uuid
language plpgsql security definer set search_path='' as $$
declare caller uuid := auth.uid();
begin
  if current_setting('transaction_isolation')<>'read committed' then
    raise exception 'payout_isolation_unsupported' using errcode='25000';
  end if;
  if caller is null or coalesce(auth.jwt()->>'is_anonymous','false')='true' then
    raise exception 'payout_authentication_required' using errcode='42501';
  end if;
  -- Global Sync/confirmation lock first, then profile, then reward rows.
  perform pg_advisory_xact_lock(20261005,1);
  perform 1 from public.profiles where id=caller and member_status::text='APPROVED' for share;
  if not found then raise exception 'payout_member_not_approved' using errcode='42501'; end if;
  return caller;
end;
$$;

-- Internal only. Caller holds the global lock; no client-supplied member ID.
create function public.payout_balance_for_user(member_id uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare confirmed numeric; pending numeric; reserved numeric; paid numeric;
begin
  if exists(select 1 from public.payouts p where p.user_id=member_id
    and p.amount_sats<>(select coalesce(sum(a.allocated_sats),0) from public.payout_allocations a where a.payout_id=p.id))
    or exists(select 1 from public.payout_allocations a join public.payouts p on p.id=a.payout_id
      join public.rewards r on r.id=a.reward_id
      where (p.user_id=member_id or r.user_id=member_id) and p.user_id<>r.user_id)
    or exists(select 1 from public.payout_allocations a join public.payouts p on p.id=a.payout_id
      join public.rewards r on r.id=a.reward_id
      where p.user_id=member_id and p.status in ('RESERVED','SENDING','UNKNOWN','SUCCEEDED')
      group by r.id,r.status,r.amount_sats,r.cancellation_status
      having r.status::text is distinct from 'CONFIRMED' or r.amount_sats is null
        or r.cancellation_status='FULL' or sum(a.allocated_sats)>r.amount_sats)
    or exists(select 1 from public.rewards r where r.user_id=member_id and r.amount_sats is not null
      and (r.amount_sats::text in ('NaN','Infinity','-Infinity') or r.amount_sats<>trunc(r.amount_sats))) then
    raise exception 'payout_ledger_inconsistent' using errcode='23514';
  end if;
  select coalesce(sum(amount_sats) filter(where status::text='CONFIRMED' and cancellation_status is distinct from 'FULL'),0),
    coalesce(sum(amount_sats) filter(where status::text='PENDING' and cancellation_status is distinct from 'FULL'),0)
    into confirmed,pending from public.rewards where user_id=member_id and amount_sats>0;
  select coalesce(sum(amount_sats) filter(where status in ('RESERVED','SENDING','UNKNOWN')),0),
    coalesce(sum(amount_sats) filter(where status='SUCCEEDED'),0)
    into reserved,paid from public.payouts where user_id=member_id;
  if confirmed-reserved-paid<0 then raise exception 'payout_ledger_inconsistent' using errcode='23514'; end if;
  return jsonb_build_object('available_sats',(confirmed-reserved-paid)::text,
    'pending_sats',pending::text,'reserved_sats',reserved::text,'paid_sats',paid::text);
end;
$$;

create function public.get_payout_balance() returns jsonb
language plpgsql security definer set search_path='' as $$
declare caller uuid; policy public.payout_policy%rowtype;
begin
  caller := public.payout_member();
  select * into strict policy from public.payout_policy where singleton for share;
  return public.payout_balance_for_user(caller) || jsonb_build_object(
    'reservations_enabled',policy.reservations_enabled,'minimum_sats',policy.minimum_sats::text);
end;
$$;

create function public.reserve_payout(p_amount_sats bigint,p_lightning_address text,p_idempotency_key uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  caller uuid; policy public.payout_policy%rowtype; existing public.payouts%rowtype;
  address text; fingerprint text; balance jsonb; remaining bigint; take bigint;
  reward record; new_id uuid; clock timestamptz := statement_timestamp();
begin
  caller := public.payout_member();
  if p_amount_sats is null or p_amount_sats<=0 or p_idempotency_key is null
    or p_lightning_address is null or length(p_lightning_address)>254 then
    raise exception 'payout_invalid_request' using errcode='22023';
  end if;
  address := btrim(p_lightning_address);
  -- Syntax only: no LNURL resolution, invoice creation or address reachability check.
  if address !~ '^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}@[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)+$' then
    raise exception 'payout_invalid_address' using errcode='22023';
  end if;
  address := split_part(address,'@',1)||'@'||lower(split_part(address,'@',2));
  fingerprint := encode(sha256(convert_to(jsonb_build_array(caller::text,p_amount_sats::text,address)::text,'UTF8')),'hex');
  balance := public.payout_balance_for_user(caller);
  select * into existing from public.payouts where user_id=caller and idempotency_key=p_idempotency_key;
  if found then
    if existing.request_fingerprint<>fingerprint or existing.amount_sats<>p_amount_sats
      or existing.lightning_address<>address then
      raise exception 'payout_idempotency_conflict' using errcode='22023';
    end if;
    return jsonb_build_object('payout_id',existing.id,'status',existing.status,'amount_sats',existing.amount_sats::text);
  end if;
  select * into strict policy from public.payout_policy where singleton for share;
  if not policy.reservations_enabled then raise exception 'payout_reservations_disabled' using errcode='55000'; end if;
  if p_amount_sats<policy.minimum_sats then raise exception 'payout_below_minimum' using errcode='22023'; end if;
  if (select count(*) from public.payouts where user_id=caller and status in ('RESERVED','SENDING','UNKNOWN'))>=policy.max_active_requests
    or (select count(*) from public.payouts where user_id=caller and created_at>=clock-interval '24 hours')>=policy.max_requests_per_24h then
    raise exception 'payout_rate_limited' using errcode='54000';
  end if;
  if p_amount_sats>(balance->>'available_sats')::numeric then
    raise exception 'payout_insufficient_balance' using errcode='22023';
  end if;
  insert into public.payouts(user_id,amount_sats,idempotency_key,request_fingerprint,lightning_address,created_at,updated_at)
    values(caller,p_amount_sats,p_idempotency_key,fingerprint,address,clock,clock) returning id into new_id;
  remaining := p_amount_sats;
  for reward in select r.id,r.amount_sats,
    (select coalesce(sum(a.allocated_sats),0) from public.payout_allocations a join public.payouts p on p.id=a.payout_id
      where a.reward_id=r.id and p.status in ('RESERVED','SENDING','UNKNOWN','SUCCEEDED')) as used
    from public.rewards r where r.user_id=caller and r.status::text='CONFIRMED' and r.amount_sats>0
      and r.cancellation_status is distinct from 'FULL'
    order by coalesce(r.confirmed_at,r.created_at),r.created_at,r.id for update of r loop
    take := least(remaining,reward.amount_sats-reward.used)::bigint;
    if take>0 then
      insert into public.payout_allocations(payout_id,reward_id,allocated_sats) values(new_id,reward.id,take);
      remaining := remaining-take;
    end if;
    exit when remaining=0;
  end loop;
  if remaining<>0 then raise exception 'payout_ledger_inconsistent' using errcode='23514'; end if;
  perform public.payout_balance_for_user(caller);
  return jsonb_build_object('payout_id',new_id,'status','RESERVED','amount_sats',p_amount_sats::text);
end;
$$;

-- Service-only cancellation of an unsent reservation. Not a payment finalizer.
create function public.cancel_reserved_payout(p_payout_id uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare request public.payouts%rowtype;
begin
  if current_setting('transaction_isolation')<>'read committed' then
    raise exception 'payout_isolation_unsupported' using errcode='25000';
  end if;
  perform pg_advisory_xact_lock(20261005,1);
  select * into request from public.payouts where id=p_payout_id for update;
  if not found then raise exception 'payout_not_found' using errcode='22023'; end if;
  if request.status='CANCELLED' then return jsonb_build_object('payout_id',request.id,'status','CANCELLED'); end if;
  if request.status<>'RESERVED' or request.invoice is not null or request.payment_hash is not null
    or exists(select 1 from public.payout_attempts where payout_id=request.id) then
    raise exception 'payout_release_requires_review' using errcode='55000';
  end if;
  update public.payouts set status='CANCELLED',completed_at=statement_timestamp(),updated_at=statement_timestamp()
    where id=request.id;
  return jsonb_build_object('payout_id',request.id,'status','CANCELLED');
end;
$$;

revoke all on function public.payout_member(),public.payout_balance_for_user(uuid),
  public.get_payout_balance(),public.reserve_payout(bigint,text,uuid),public.cancel_reserved_payout(uuid)
  from public,anon,authenticated,service_role;
grant execute on function public.get_payout_balance(),public.reserve_payout(bigint,text,uuid) to authenticated;
grant execute on function public.cancel_reserved_payout(uuid) to service_role;
notify pgrst,'reload schema';
commit;
