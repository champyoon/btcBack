# Shopping reward confirmation (local implementation only)

## Scope and accepted risk

This implements the approved simple 60-day policy using stored
`confirm_eligible_at`, not a fresh purchase-date calculation or partner settlement
check. It is independent of the UNAPPROVED cancellation safety migration
`202611090001_coupang_cancellation_safety.sql`. Never apply that migration as a
prerequisite. Existing cancellation/sync/attendance code is unchanged.

Known operational risks remain: the currently deployed sync can skip new
cancellations for CONFIRMED rewards; a seven-day report window can miss delayed
or uncollected cancellations. This function does not inspect the proposed inbox,
nor prove that today's provider sync succeeded. 18:30 is NOT a success barrier.
Approval of this simple policy does not make it safe to use as a payout ledger.
No Lightning or automatic payout is implemented. Before adding payouts, resolve
late cancellations, PAID protection, loss accounting and transactional payout locks.

## Objects and behavior

- Install only `migrations/202611110001_confirm_eligible_shopping_rewards.sql`.
- RPC: `public.confirm_eligible_shopping_rewards()` (no client parameters).
- Server-only aggregate log: `public.shopping_reward_confirmation_runs`.
- Cron registration is separately prepared in
  `operations/register_shopping_reward_confirmation_cron.sql` and starts INACTIVE.
- UTC schedule `30 9 * * *` is daily 18:30 KST. Existing jobs are not changed.

Targets must have source_type SHOPPING, merchant COUPANG, status PENDING,
finite confirm_eligible_at <= transaction NOW, positive amount_sats, finite
created_at <= confirm_eligible_at, confirmed_at NULL, and cancellation_status
other than FULL. PARTIAL with positive remaining sats is eligible. NULL/infinite
dates, inconsistent confirmed_at/FULL, zero/negative sats are excluded and counted
as invalid_pending_count; no invalid rows are repaired. Future valid dates are
not counted as invalid. Neither legacy_fixed quotes nor null quote metadata are
recalculated by this function.

Only rewards.status and rewards.confirmed_at are updated. Even updated_at is not
explicitly changed; inspect live triggers for additional side effects. History,
purchase amounts, stored rates, ownership and source keys are not changed.
The RPC and Sync share pg_advisory_xact_lock(20261005,1), then use an atomic
conditional UPDATE. A replay finds no eligible already-confirmed rows. The lock
serializes their DB mutations, NOT HTTP fetching or an independently written
payout function. Caller transaction rollback also rolls back confirmation/logging.

JSON result: success, run_id, executed_at, confirmed_count, confirmed_sats,
invalid_pending_count. confirmed_sats is a decimal STRING to preserve exact
integer totals in JavaScript. Logs contain no member/order identifiers or tokens.
Successful runs, including zero-target runs, are recorded atomically. On error the
RPC raises, changes roll back and pg_cron records failure; there is no success log
for a failed transaction. Restrict access to database error details and run logs.
Log retention is manual; no cleanup job is added.

RLS is enabled on the log; PUBLIC/anon/authenticated have no privileges. Only
service_role receives EXECUTE and log SELECT, besides the postgres owner. The
function is SECURITY DEFINER with empty search_path and qualified table names.
No new user session, API key, Edge Function or network call is needed.

## Before application: read-only checks

The live reward DDL/status enum is not exported in this repo. Tests use the
existing repository fixture plus a simulated PAID enum value; this does NOT
verify live status types, RLS, grants, triggers or multi-connection behavior.
The November 9 counts (45 shopping / 74 attendance) are historical only.

Back up and verify restore capability, then run these read-only inspections after
operator approval. They are NOT executed by the implementation task.

```sql
select version from supabase_migrations.schema_migrations order by version;
select column_name,udt_name,is_nullable,column_default
from information_schema.columns where table_schema='public' and table_name='rewards';
select conname,pg_get_constraintdef(oid) from pg_constraint
where conrelid='public.rewards'::regclass;
select tgname,pg_get_triggerdef(oid) from pg_trigger
where tgrelid='public.rewards'::regclass and not tgisinternal;
select source_type,merchant,status,count(*),sum(amount_sats)
from public.rewards group by source_type,merchant,status;
select count(*) as pending,
 count(*) filter(where confirm_eligible_at<=now()) as date_elapsed
from public.rewards where source_type='SHOPPING' and merchant='COUPANG' and status='PENDING';
select count(*) as actual_targets,coalesce(sum(amount_sats),0) as target_sats
from public.rewards where source_type='SHOPPING' and merchant='COUPANG' and status='PENDING'
 and confirm_eligible_at<=now() and isfinite(confirm_eligible_at)
 and created_at is not null and isfinite(created_at) and confirm_eligible_at>=created_at
 and amount_sats>0 and confirmed_at is null and cancellation_status is distinct from 'FULL';
select count(*) as invalid_pending from public.rewards
where source_type='SHOPPING' and merchant='COUPANG' and status='PENDING'
 and (amount_sats is null or amount_sats<=0 or confirm_eligible_at is null
 or not isfinite(confirm_eligible_at) or created_at is null or not isfinite(created_at)
 or confirm_eligible_at<created_at or confirmed_at is not null or cancellation_status='FULL');
select extname,extversion from pg_extension where extname='pg_cron';
select current_setting('cron.timezone',true);
-- Run only when pg_cron is installed; do not print job commands/secrets.
select jobid,jobname,schedule,active,username,database from cron.job;
```

Review the current Sync definition and privileges too. A privileged SQL Editor
session may see all rows; that does not prove ordinary-member access is denied.
Capture before/after row snapshots in secure backup tooling, not public logs.

## Selective installation: do not use bulk db push

`supabase db push`, `migration up`, and `--include-all` may also apply the pending
202611090001 cancellation migration. DO NOT use them for this release. Do not
modify old files or use migration repair to mark the held migration applied.

After explicit approval, open ONLY the 202611110001 file in Supabase SQL Editor
and execute its complete transaction as postgres. Alternatively use a direct
psql connection with an interactive password prompt and exactly one -f file:

```powershell
# APPROVAL REQUIRED. Substitute a verified host/user from the Dashboard connection panel.
psql -X -W -h '<verified-db-host>' -p 5432 -U '<verified-db-user>' -d postgres -v ON_ERROR_STOP=1 -f .\supabase\migrations\202611110001_confirm_eligible_shopping_rewards.sql
```

Do not execute both methods. The installer refuses existing same-name objects
instead of overwriting them; after a disconnected client inspect installation
before retrying. A failed install transaction leaves no partial objects. It does
not invoke the RPC or create a cron job and does not change any reward rows.

Manual SQL execution does not automatically update Supabase CLI migration
tracking. Record the exact file hash/time and actual application in the release
record; retain the held migration as genuinely unapplied. Resolve selective-release
history against the real applied files before any future CLI migration operation.
Do not fabricate history records or assume this repo is now safe for bulk push.

## Post-install inspection and manual execution

```sql
select oid::regprocedure,prosecdef,proconfig,proacl from pg_proc
where pronamespace='public'::regnamespace and proname='confirm_eligible_shopping_rewards';
select r,has_function_privilege(r,'public.confirm_eligible_shopping_rewards()','EXECUTE')
from unnest(array['anon','authenticated','service_role']) r;
select relrowsecurity,relacl from pg_class
where oid='public.shopping_reward_confirmation_runs'::regclass;
```

Verify data snapshots are unchanged and all target/invalid counts again.
ONLY after explicit approval, this SELECT performs WRITES:

```sql
select public.confirm_eligible_shopping_rewards();
```

Check the returned totals and aggregate log against the approved target count.
The transaction's NOW is the common cutoff/confirmed_at. Rewards becoming eligible
after the cutoff wait for the next call. A timeout/disconnection can occur after
commit: inspect logs and current state before retrying; replay is idempotent.

## Register separately, then activate separately

After checking pg_cron and postgres execution permissions, execute ONLY
`operations/register_shopping_reward_confirmation_cron.sql` in SQL Editor. It
registers one job INACTIVE, with no secrets and no RPC call. Re-registration of
an identical job preserves its existing active state; a conflicting definition
fails instead of overwriting. UTC/GMT is required; do not change a project-wide
timezone just to make this script pass.

After inspecting that exactly one matching job exists, approval is required for
activation. The following statement is operational, NOT a read-only check:

```sql
select cron.alter_job(jobid,active:=true) from cron.job
where jobname='btcback-confirm-eligible-shopping-rewards'
 and schedule='30 9 * * *' and username=current_user and database=current_database()
 and command='select public.confirm_eligible_shopping_rewards();';
```

No change is made to the 18:00 Sync job. No success dependency is assumed; a failed
Sync day can still confirm a reward whose cancellation was not collected. This
is an explicitly accepted limitation of the requested standalone policy.

## Observe, stop, recover

Read-only inspection:

```sql
select * from public.shopping_reward_confirmation_runs order by executed_at desc limit 20;
select d.jobid,d.status,d.start_time,d.end_time,d.return_message
from cron.job_run_details d join cron.job j on j.jobid=d.jobid
where j.jobname='btcback-confirm-eligible-shopping-rewards'
order by d.start_time desc limit 20;
select status,count(*),sum(amount_sats) from public.rewards
where source_type='SHOPPING' and merchant='COUPANG' group by status;
```

Cron failure details may contain database error context: restrict these diagnostics
to operators. The aggregate table, not cron's generic SELECT row count, supplies
confirmed counts/sats. Jobs/History in the Supabase Dashboard also shows execution.

Stop future execution (approval required; does not cancel an already running job):

```sql
select cron.alter_job(jobid,active:=false) from cron.job
where jobname='btcback-confirm-eligible-shopping-rewards';
```

Failures roll back the complete RPC; diagnose and explicitly rerun when safe.
Do not mass-reset CONFIRMED to PENDING as a rollback. After successful confirmation,
restore/compensate only with reviewed before-images and attention to intervening
sync activity. No automatic reversal or payment rollback is provided.

## Local verification

`node --test tests/shopping-reward-confirmation.test.cjs` executes actual SQL with
the old sync/live-rate migrations, WITHOUT the held cancellation migration.
C01-C14 plus ACL, atomic rollback and installation collision checks are included.
PGlite queued burst calls verify idempotency but do not simulate separate Postgres
sessions contending for a lock. Cron functions are SQL stubs, not a running worker.
Real multi-session Sync/confirmation contention and scheduled execution must be
verified on an explicitly approved isolated PostgreSQL environment before rollout.
`npm test` additionally runs all existing tests, including the independent held
cancellation migration tests. Their success is NOT approval to deploy that file.

Official Cron reference: https://supabase.com/docs/guides/cron/quickstart
