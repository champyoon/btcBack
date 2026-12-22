-- Phase 1 prerequisite inspection only. Run manually in the intended project's
-- SQL Editor as an authorized operator. No migrations, RPC calls or writes.
-- No member identifiers, addresses, invoices, JWTs or wallet secrets are returned.
-- Naming-based discovery cannot prove that external/manual payments never occurred.
-- Keep payout activation disabled until schema and historical payments are reviewed.
begin transaction isolation level repeatable read read only;

with relations as (
  select c.oid, n.nspname, c.relname, c.relkind, c.relrowsecurity,
    c.relforcerowsecurity, pg_get_userbyid(c.relowner) as owner
  from pg_class c join pg_namespace n on n.oid=c.relnamespace
  where n.nspname not in ('pg_catalog','information_schema')
    and n.nspname not like 'pg_toast%' and n.nspname not like 'pg_temp%'
    and c.relkind in ('r','p','v','m','f')
    and (c.relname ~* '(reward|payout|withdraw|payment|ledger|allocation|settlement)'
      or (n.nspname='public' and c.relname in ('profiles','admin_users')))
), routines as (
  select p.oid, n.nspname, p.proname, pg_get_function_identity_arguments(p.oid) as arguments,
    pg_get_userbyid(p.proowner) as owner, p.prosecdef, p.proconfig
  from pg_proc p join pg_namespace n on n.oid=p.pronamespace
  where n.nspname not in ('pg_catalog','information_schema') and p.prokind='f'
    and p.proname ~* '(reward|payout|withdraw|payment|ledger|allocation|settlement|attendance)'
)
select jsonb_pretty(jsonb_build_object(
  'observed_at',now(),
  'database',current_database(),
  'operator_role',current_user,
  'relations',(select jsonb_agg(to_jsonb(r) order by nspname,relname) from relations r),
  'columns',(select jsonb_agg(jsonb_build_object(
    'schema',r.nspname,'table',r.relname,'column',a.attname,
    'type',format_type(a.atttypid,a.atttypmod),'not_null',a.attnotnull)
    order by r.nspname,r.relname,a.attnum)
    from relations r join pg_attribute a on a.attrelid=r.oid
    where a.attnum>0 and not a.attisdropped),
  'constraints',(select jsonb_agg(jsonb_build_object(
    'schema',r.nspname,'table',r.relname,'name',c.conname,
    'definition',pg_get_constraintdef(c.oid)))
    from relations r join pg_constraint c on c.conrelid=r.oid),
  'status_enum_values',(select jsonb_agg(jsonb_build_object(
    'column',a.attname,'label',e.enumlabel) order by a.attname,e.enumsortorder)
    from pg_attribute a join pg_enum e on e.enumtypid=a.atttypid
    where a.attrelid=to_regclass('public.rewards') and a.attname='status'),
  'policies',(select jsonb_agg(to_jsonb(p)) from pg_policies p
    join relations r on r.nspname=p.schemaname and r.relname=p.tablename),
  'client_table_privileges',(select jsonb_agg(jsonb_build_object(
    'schema',r.nspname,'table',r.relname,'role',roles.rolname,
    'select',has_table_privilege(roles.oid,r.oid,'SELECT'),
    'insert',has_table_privilege(roles.oid,r.oid,'INSERT'),
    'update',has_table_privilege(roles.oid,r.oid,'UPDATE'),
    'delete',has_table_privilege(roles.oid,r.oid,'DELETE')))
    from relations r cross join pg_roles roles
    where roles.rolname in ('anon','authenticated','service_role')),
  'column_grants',(select jsonb_agg(to_jsonb(g)) from information_schema.column_privileges g
    join relations r on r.nspname=g.table_schema and r.relname=g.table_name),
  'triggers',(select jsonb_agg(jsonb_build_object(
    'schema',r.nspname,'table',r.relname,'name',t.tgname,'enabled',t.tgenabled,
    'function',t.tgfoid::regprocedure::text))
    from relations r join pg_trigger t on t.tgrelid=r.oid where not t.tgisinternal),
  'functions',(select jsonb_agg(to_jsonb(f) || jsonb_build_object(
    'execute_roles',(select jsonb_agg(jsonb_build_object('role',roles.rolname,
      'execute',has_function_privilege(roles.oid,f.oid,'EXECUTE')))
      from pg_roles roles where roles.rolname in ('anon','authenticated','service_role'))))
    from routines f),
  'reward_totals',(select jsonb_agg(to_jsonb(t)) from (
    select source_type::text,merchant::text,status::text,count(*) as count,
      coalesce(sum(amount_sats),0)::text as sats
    from public.rewards group by source_type,merchant,status
  ) t),
  'confirmed_gross_not_verified_withdrawable',(select jsonb_build_object(
    'count',count(*),'sats',coalesce(sum(amount_sats),0)::text)
    from public.rewards where status::text='CONFIRMED'),
  'legacy_paid',(select jsonb_build_object('count',count(*),
    'sats',coalesce(sum(amount_sats),0)::text)
    from public.rewards where status::text='PAID'),
  'inconsistent_rewards',(select jsonb_build_object(
    'nonpositive_or_null_sats',count(*) filter(where amount_sats is null or amount_sats<=0),
    'confirmed_without_time',count(*) filter(where status::text='CONFIRMED' and confirmed_at is null),
    'confirmed_full_cancel',count(*) filter(where status::text='CONFIRMED' and cancellation_status='FULL'))
    from public.rewards)
)) as payout_preflight;

-- Versions only: never select stored migration statements (may contain secrets).
select version from supabase_migrations.schema_migrations order by version;
commit;
