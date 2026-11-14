-- Separate approval required. Registers INACTIVE only; never calls the RPC.
begin;
set local lock_timeout='5s';
do $$
declare
  existing record;
  job_id bigint;
  job_name constant text := 'btcback-confirm-eligible-shopping-rewards';
  command_sql constant text := 'select public.confirm_eligible_shopping_rewards();';
begin
  if current_user<>'postgres' then raise exception 'Register as postgres'; end if;
  if to_regprocedure('public.confirm_eligible_shopping_rewards()') is null then
    raise exception 'Install confirmation RPC first';
  end if;
  if to_regclass('cron.job') is null or to_regprocedure('cron.schedule(text,text,text)') is null then
    raise exception 'Enable and review pg_cron first';
  end if;
  if coalesce(nullif(current_setting('cron.timezone',true),''),'GMT') not in ('UTC','GMT','Etc/UTC','Etc/GMT') then
    raise exception 'cron.timezone must be UTC/GMT';
  end if;
  perform pg_advisory_xact_lock(20261111,1);
  if (select count(*) from cron.job where jobname=job_name)>1 then
    raise exception 'Duplicate confirmation jobs require review';
  end if;
  select * into existing from cron.job where jobname=job_name;
  if found then
    if existing.schedule<>'30 9 * * *' or existing.command<>command_sql
      or existing.username<>current_user or existing.database<>current_database() then
      raise exception 'Existing confirmation job differs; no overwrite performed';
    end if;
    -- Exact rerun preserves its existing active/inactive state.
  else
    job_id := cron.schedule(job_name,'30 9 * * *',command_sql);
    perform cron.alter_job(job_id,active:=false);
  end if;
end;
$$;
commit;
