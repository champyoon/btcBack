-- Review separately. No activation, sender, cron or reward changes.
begin;
set local lock_timeout='5s';
-- All new reservations must pass the server wallet gate.
revoke execute on function public.reserve_payout(bigint,text,uuid) from authenticated;

create function public.payout_dispatch_snapshot(p_member uuid,p_key uuid,p_amount bigint,p_address text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare prior public.payouts%rowtype; pid uuid;
  prior_sub text:=current_setting('request.jwt.claim.sub',true);
  prior_claims text:=current_setting('request.jwt.claims',true);
begin
  if current_setting('transaction_isolation') <> 'read committed' then raise exception 'unsupported_isolation'; end if;
  perform pg_advisory_xact_lock(20261005,1);
  perform 1 from public.profiles where id=p_member and member_status::text='APPROVED' for share;
  if not found then raise exception 'payout_member_not_approved'; end if;
  select * into prior from public.payouts where user_id=p_member and idempotency_key=p_key;
  if found then
    if prior.amount_sats is distinct from p_amount or prior.lightning_address is distinct from p_address then
      raise exception 'payout_idempotency_conflict';
    end if;
    return jsonb_build_object('status',prior.status);
  end if;
  if not exists(select 1 from public.payout_policy where reservations_enabled) then
    raise exception 'payout_disabled';
  end if;
  -- Single wallet, one unresolved request at a time. Retained rows are append-only.
  if exists(select 1 from public.payouts where status in ('RESERVED','SENDING','UNKNOWN')) then
    raise exception 'wallet_busy';
  end if;
  if p_amount>(public.payout_balance_for_user(p_member)->>'available_sats')::numeric then
    return jsonb_build_object('status','amount');
  end if;
  perform set_config('request.jwt.claim.sub',p_member::text,true);
  perform set_config('request.jwt.claims',jsonb_build_object('sub',p_member)::text,true);
  pid:=(public.reserve_payout(p_amount,p_address,p_key)->>'payout_id')::uuid;
  perform set_config('request.jwt.claim.sub',coalesce(prior_sub,''),true);
  perform set_config('request.jwt.claims',coalesce(prior_claims,''),true);
  return jsonb_build_object('reservation_id',pid,'generation',(select count(*)::text from public.payouts));
end;
$$;

create function public.begin_payout_dispatch(p_member uuid,p_key uuid,p_amount bigint,p_address text,
  p_generation bigint,p_balance_msats bigint,p_fee_cap_msats bigint,p_invoice text,p_hash text,
  p_event text,p_expires_at timestamptz)
returns jsonb language plpgsql security definer set search_path='' as $$
declare pid uuid; prior text;
begin
  if current_setting('transaction_isolation') <> 'read committed' then raise exception 'unsupported_isolation'; end if;
  perform pg_advisory_xact_lock(20261005,1);
  perform 1 from public.profiles where id=p_member and member_status::text='APPROVED' for share;
  if not found then raise exception 'payout_member_not_approved'; end if;
  perform 1 from public.payout_policy where reservations_enabled and minimum_sats<=p_amount for share;
  if not found then raise exception 'payout_disabled'; end if;
  if (select count(*) from public.payouts) is distinct from p_generation
    or p_balance_msats is null or p_fee_cap_msats is null or p_fee_cap_msats<=0
    or p_balance_msats < p_amount::numeric*1000+p_fee_cap_msats then raise exception 'wallet_unavailable'; end if;
  if p_invoice is null or p_hash is null or p_event is null or p_expires_at is null
    or not isfinite(p_expires_at) or p_expires_at<=clock_timestamp()+interval '30 seconds'
    then raise exception 'invalid_payment'; end if;
  select id,status into pid,prior from public.payouts where user_id=p_member and idempotency_key=p_key
    and amount_sats=p_amount and lightning_address=p_address for update;
  if not found then raise exception 'invalid_reservation'; end if;
  if prior<>'RESERVED' then return jsonb_build_object('status',prior); end if;
  perform public.payout_balance_for_user(p_member);
  if exists(select 1 from public.payouts where id<>pid and status in ('RESERVED','SENDING','UNKNOWN'))
    or exists(select 1 from public.payout_attempts where payout_id=pid) then raise exception 'wallet_busy'; end if;
  update public.payouts set status='SENDING',invoice=p_invoice,payment_hash=p_hash,updated_at=clock_timestamp()
    where id=pid and status='RESERVED' and invoice is null and payment_hash is null;
  if not found then raise exception 'invalid_dispatch'; end if;
  insert into public.payout_attempts(payout_id,nwc_request_event_id,payment_hash,status)
    values(pid,p_event,p_hash,'SENDING');
  return jsonb_build_object('dispatch_id',pid);
end;
$$;

create function public.finish_payout_dispatch(p_id uuid,p_event text,p_hash text,p_result text,p_fee bigint)
returns text language plpgsql security definer set search_path='' as $$
declare prior text;
begin
  perform pg_advisory_xact_lock(20261005,1);
  select status into prior from public.payouts where id=p_id and payment_hash=p_hash for update;
  if not found or p_result is null or p_result not in ('SUCCEEDED','FAILED','UNKNOWN') then
    raise exception 'invalid_result';
  end if;
  if not exists(select 1 from public.payout_attempts where payout_id=p_id and payment_hash=p_hash
    and nwc_request_event_id=p_event and status=prior) then raise exception 'attempt_mismatch'; end if;
  if prior=p_result then return prior; end if;
  if prior not in ('SENDING','UNKNOWN') then raise exception 'terminal_payout'; end if;
  update public.payout_attempts set status=p_result,fee_paid_msats=p_fee,updated_at=clock_timestamp(),
    error_code=case p_result when 'UNKNOWN' then 'UNVERIFIED' when 'FAILED' then 'NOT_SENT' end
    where payout_id=p_id and nwc_request_event_id=p_event;
  update public.payouts set status=p_result,updated_at=clock_timestamp(),
    completed_at=case when p_result<>'UNKNOWN' then clock_timestamp() end where id=p_id;
  return p_result;
end;
$$;
revoke all on function public.payout_dispatch_snapshot(uuid,uuid,bigint,text),
 public.begin_payout_dispatch(uuid,uuid,bigint,text,bigint,bigint,bigint,text,text,text,timestamptz),
 public.finish_payout_dispatch(uuid,text,text,text,bigint) from public,anon,authenticated,service_role;
grant execute on function public.payout_dispatch_snapshot(uuid,uuid,bigint,text),
 public.begin_payout_dispatch(uuid,uuid,bigint,text,bigint,bigint,bigint,text,text,text,timestamptz),
 public.finish_payout_dispatch(uuid,text,text,text,bigint) to service_role;
notify pgrst,'reload schema';
commit;
