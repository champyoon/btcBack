\set ON_ERROR_STOP on
-- Disposable local database only. No operating credentials or production data.
do $$begin
 if current_database()<>'btcback_payout_test' or current_user<>'postgres' then
   raise exception 'Disposable btcback_payout_test database as postgres required';
 end if;
end$$;
create role anon;
create role authenticated;
create role service_role bypassrls;
create schema auth;
create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz);
create function auth.uid() returns uuid language sql stable as $$
 select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid
$$;
create function auth.jwt() returns jsonb language sql stable as $$
 select coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb
$$;
grant usage on schema auth to anon,authenticated,service_role;
\ir ../../supabase/admin_access.sql
\ir ../../supabase/migrations/202609090001_membership_identity.sql
alter table public.profiles add column coupang_sub_id text;
create table public.rewards(
 id uuid primary key default gen_random_uuid(),user_id uuid not null references public.profiles(id),
 source_type text not null,merchant text,source_txn_key text not null unique,
 purchase_amount numeric,purchase_currency text,amount_sats bigint not null check(amount_sats>=0),
 status text not null check(status in ('PENDING','CONFIRMED','CANCELLED')),
 confirm_eligible_at timestamptz,confirmed_at timestamptz,
 created_at timestamptz not null default now(),updated_at timestamptz not null default now()
);
alter table public.rewards enable row level security;
grant select on public.rewards to authenticated;
create policy self_rewards on public.rewards for select to authenticated using(user_id=auth.uid());
\ir ../../supabase/migrations/202610050001_coupang_reward_sync.sql
\ir ../../supabase/migrations/202610210001_coupang_reward_live_rate.sql
\ir ../../supabase/migrations/202611110001_confirm_eligible_shopping_rewards.sql
\ir ../../supabase/migrations/202612060001_payout_reservations.sql
insert into auth.users values('11111111-1111-4111-8111-111111111111','fixture@example.test',now());
update public.profiles set member_status='APPROVED',coupang_sub_id='channel1';
insert into public.admin_users(user_id,email) values('11111111-1111-4111-8111-111111111111','fixture@example.test');
insert into public.rewards(user_id,source_type,merchant,source_txn_key,amount_sats,status,confirmed_at)
values('11111111-1111-4111-8111-111111111111','SHOPPING','COUPANG','SYNTHETIC-PAYOUT',1000,'CONFIRMED',now());
update public.payout_policy set history_reviewed_at=now(),reservations_enabled=true;
