# Phase 1 PostgreSQL verification gate

## Current result

On 2026-12-06, Docker access became available and the fixture and independent
connection tests were executed on PostgreSQL 17.12 (Debian, x86_64). The container
used network mode `none` and no published ports. No production credentials or
databases were accessed. The automated runner is
`node scripts/check-payout-postgres.cjs`, after the fixture setup below.
Unlike PGlite, it observes distinct backend PIDs and `pg_blocking_pids()` before
allowing the holding transaction to finish. Each connection has a 20-second
statement timeout. Execution failure is not treated as a successful lock test.

Final runner result: **ALL POSTGRES CHECKS PASS**, exit code 0. This includes
seven independent-session blocking scenarios, actual role operations/ACLs/RLS,
six owner-seeded lifecycle balance invariants, service-only unsent cancellation
and refusal to release UNKNOWN. The focused PGlite suite was also rerun: 17 PASS.
The full application suite was not rerun in this follow-up (no application or
migration logic changed). The disposable container was removed after testing.

Observed A/B backend pairs from this run:

| Scenario | A / B PID |
| --- | --- |
| Distinct keys, insufficient balance after wait | 110 / 131 |
| Same key, one payout | 186 / 208 |
| First transaction rollback | 266 / 288 |
| Confirmation holds lock first | 346 / 368 |
| Reservation holds lock before confirmation | 424 / 444 |
| Sync holds lock first | 503 / 523 |
| Reservation holds lock before Sync | 580 / 601 |

The first fixture run exposed a missing required `admin_users.email` value in
synthetic setup. The fixture was corrected and installed successfully from
scratch in a replacement container. The payout migration itself was unchanged.

## Disposable local server

After starting Docker Desktop, run from `C:\btcBack`. The container has no network
and no published ports; trust authentication is for this disposable container
only. Do not substitute a remote host or operating database connection.
Use the PostgreSQL major version matching the target project; 17 is the example.

```powershell
docker run --name btcback-payout-check --network none -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB=btcback_payout_test -v "${PWD}:/work:ro" -d postgres:17
docker exec btcback-payout-check pg_isready -U postgres -d btcback_payout_test
docker exec btcback-payout-check psql -X -U postgres -d btcback_payout_test -v ON_ERROR_STOP=1 -f /work/tests/postgres/payout-fixture.sql
```

Wait until `pg_isready` succeeds before loading the fixture. The fixture requires
an empty database and creates synthetic auth roles/functions and one APPROVED
member with 1,000 CONFIRMED sats. It loads the actual existing Sync, confirmation
and new reservation migrations, not the held cancellation migration. Any fixture
failure is FAIL and must be investigated; do not continue with a partial fixture.
This verifies engine SQL compatibility, not Supabase JWT/PostgREST integration.

## Independent sessions: over-reservation and replay

Open two terminals, running this command in each (independent backend sessions):

```powershell
docker exec -it btcback-payout-check psql -X -U postgres -d btcback_payout_test
```

Session A:

```sql
begin;
set local role authenticated;
set local statement_timeout='60s';
select set_config('request.jwt.claim.sub','11111111-1111-4111-8111-111111111111',true);
select public.reserve_payout(1000,'fixture@wallet.example','aaaaaaaa-aaaa-4aaa-8aaa-000000000001');
-- Leave transaction OPEN.
```

Session B:

```sql
begin;
set local role authenticated;
set local statement_timeout='60s';
select set_config('request.jwt.claim.sub','11111111-1111-4111-8111-111111111111',true);
select public.reserve_payout(1000,'fixture@wallet.example','aaaaaaaa-aaaa-4aaa-8aaa-000000000002');
```

B must wait. Within 60 seconds, execute `commit;` in A. B must fail with
`payout_insufficient_balance`; execute `rollback;` in B. Repeat B's transaction
with key ending `000001`: it must return A's payout ID without another allocation.
For a simultaneous same-key test, reset the synthetic ledger using the block
below and repeat A/B with the same key: B must wait, then return A's ID.
For rollback testing, reset, repeat distinct keys and use `rollback;` in A:
B must succeed; commit B. A timeout is inconclusive, not a concurrency PASS.

Inspect from a third owner session while B waits:

```sql
select pid,wait_event_type,wait_event,pg_blocking_pids(pid)
from pg_stat_activity where datname=current_database() and pid<>pg_backend_pid();
```

After both sessions finish, check:

```sql
select count(*),sum(amount_sats) from public.payouts;
select sum(allocated_sats) from public.payout_allocations;
-- Expected: one payout, 1000 requested, 1000 allocated.
begin;
set local role authenticated;
select set_config('request.jwt.claim.sub','11111111-1111-4111-8111-111111111111',true);
select public.get_payout_balance(); -- available=0, reserved=1000
rollback;
```

Reset ONLY the fixture, with both test sessions idle:

```sql
do $$begin
 if current_database()<>'btcback_payout_test' then raise exception 'Wrong database'; end if;
 delete from public.payout_attempts;
 delete from public.payout_allocations;
 delete from public.payouts;
end$$;
```

## Role and invariant checks

In the disposable owner session inspect the effective ACL matrix:

```sql
select role_name,table_name,
 has_table_privilege(role_name,'public.'||table_name,'SELECT') as full_select,
 has_table_privilege(role_name,'public.'||table_name,'INSERT') as ins,
 has_table_privilege(role_name,'public.'||table_name,'UPDATE') as upd,
 has_table_privilege(role_name,'public.'||table_name,'DELETE') as del
from unnest(array['anon','authenticated','service_role']) role_name
cross join unnest(array['payouts','payout_allocations','payout_attempts','payout_policy']) table_name;
select role_name,fn,has_function_privilege(role_name,'public.'||fn,'EXECUTE') as execute
from unnest(array['anon','authenticated','service_role']) role_name
cross join unnest(array['payout_member()','payout_balance_for_user(uuid)',
 'get_payout_balance()','reserve_payout(bigint,text,uuid)','cancel_reserved_payout(uuid)']) fn;
```

All direct writes must be false. Only service_role has full table SELECT.
Authenticated has column SELECT on safe payout fields, not whole-table SELECT.
Only authenticated executes balance/reserve; only service_role executes cancel;
neither internal function is executable by these roles.
Actually attempt each operation with `begin; set local role ROLE; ...; rollback;`:

- anon: `select id from public.payouts` and balance RPC must deny.
- authenticated with fixture JWT subject: `select id,status from public.payouts`
  succeeds; `select invoice from public.payouts` and status UPDATE must deny.
- authenticated with absent/different JWT subject: no other member payout rows;
  balance/reserve must reject if no APPROVED profile.
- service_role: SELECT succeeds despite RLS (BYPASSRLS); direct UPDATE and member
  RPCs deny; cancel succeeds only for an unsent RESERVED payout.

After a reservation, the following owner-only state seeds model future states,
NOT a real sender or valid public state-transition API:

```sql
update public.payouts set status='UNKNOWN',completed_at=null;
-- Repeat member get_payout_balance: available=0, reserved=1000.
update public.payouts set status='SENDING',completed_at=null;
-- available=0, reserved=1000.
update public.payouts set status='SUCCEEDED',completed_at=now();
-- available=0, reserved=0, paid=1000.
update public.payouts set status='FAILED',completed_at=now();
-- available=1000, reserved=0, paid=0.
update public.payouts set status='CANCELLED',completed_at=now();
-- available=1000, reserved=0, paid=0.
select p.id from public.payouts p where p.amount_sats <>
 (select coalesce(sum(a.allocated_sats),0) from public.payout_allocations a where a.payout_id=p.id);
-- Always zero mismatches; allocations are retained in all states.
```

## Sync/confirmation locking review

Actual order in current migrations:

- Sync: admin row FOR SHARE -> `(20261005,1)` -> reward FOR UPDATE -> matching
  profiles FOR SHARE.
- Confirmation: `(20261005,1)` -> eligible reward UPDATE.
- Reservation: `(20261005,1)` -> profile FOR SHARE -> policy FOR SHARE -> reward
  FOR UPDATE. Balance uses the same lock; unsent cancellation uses lock -> payout.

The profile/reward order differs, but the global lock serializes their acquisition
in these RPCs. Reservation does not acquire admin rows, so Sync's preceding admin
lock does not itself form a cycle. No cycle identified for standalone calls.
This is static reasoning, not a PostgreSQL deadlock test or an unconditional
guarantee: transactions which first lock reward/profile/admin rows and then call
these RPCs, privileged manual edits, future senders or triggers can reverse order.
Use one RPC per transaction, never hold network work inside these transactions.

For real lock tests: reset fixture; hold A's reservation transaction open and in
B invoke either of the actual RPCs below. B must block until A commits/rolls back
and then succeed without deadlock. Reverse the order by opening a transaction in
B, invoking one RPC and leaving it open before reserving in A. Commit B to release.

```sql
select public.confirm_eligible_shopping_rewards();
select public.sync_coupang_rewards(
 '11111111-1111-4111-8111-111111111111','[]'::jsonb,
 100000000,clock_timestamp(),'upbit');
```

The empty Sync batch tests the actual entry lock and auth, not product processing.
Existing isolated Sync tests cover product logic; real concurrent product-update
coverage remains an additional gate. Keep waits under five minutes (quote expiry).
Capture engine version, backend PIDs, outputs and any deadlock/timeout errors.

After finishing, remove only the explicitly named disposable container:

```powershell
docker stop btcback-payout-check
docker rm btcback-payout-check
```

Live-schema and PostgREST/JWT verification remain separate activation gates.
The concurrent Sync case uses an empty batch and the confirmation case has no
eligible pending rows: they exercise the actual RPC locks, not concurrent
product/confirmation mutations. Multi-instance load, arbitrary external row-lock
transactions, and reserved-fund cancellation reconciliation remain untested here.
No migration change was justified by the tested scenarios.
