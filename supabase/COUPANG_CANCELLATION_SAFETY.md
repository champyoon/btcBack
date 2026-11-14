# Coupang cancellation safety rollout

Status: local implementation and isolated PGlite tests only. No production changes.
This document supersedes the cancellation behavior in the original design notes
and the `confirmed_unchanged` behavior of the older sync migrations.

## Apply boundary

New migration: `202611090001_coupang_cancellation_safety.sql`.
Apply AFTER `202610210001_coupang_reward_live_rate.sql` and all existing prerequisites.
The RPC signature, admin check, service-role execute privilege, quote validation,
advisory lock and reward row locks remain unchanged. No Edge Function changes or
redeployment are needed. No scheduler or automatic confirmation is introduced.

The migration adds two reward columns and one server-only evidence table. It
replaces only the RPC definition; it contains no reward/history backfill UPDATE
or DELETE. Existing sats, quote metadata, ownership, history and timestamps remain
unchanged on application. The adjustment column is NULL for untouched old rows:
NULL means not reconciled by this version, NOT proof that history already balances.
Reapplication is supported. Review any pre-existing objects with these names first.

## Accounting contract

Purchase events keep the original per-product sats and stored quote. Cancellation
events also keep signed per-event rounded sats as immutable evidence. Neither
old PURCHASE nor old CANCEL history is rewritten to remove rounding differences.

For an order with cancellations, effective sats are:

```
min(sum(PURCHASE amount_sats),
    floor(sum(PURCHASE and CANCEL commission) * 0.90 * 100000000 / stored_rate))
```

Full GMV cancellation yields zero. Negative net GMV or commission is rejected
atomically, not silently clamped. A zero sats balance caused only by rounding is
not a full cancellation. The purchase cap prevents cumulative rounding from
creating sats beyond the original product-level awards. Without cancellations,
the old product-level purchase sum is unchanged.

`cancellation_sats_adjustment = effective_sats - sum(history.amount_sats)`.
This is a projection reconciliation field, not a new provider event. It can be
positive or negative; never sum it repeatedly across sync calls. Once reconciled:
`effective_sats = sum(history.amount_sats) + cancellation_sats_adjustment`.
Reporting must not assume raw history sats alone equal the current balance.

Only newly inserted history causes projection calculation. Duplicate-only syncs
preserve the entire reward, including old rounding differences. A new cancellation
reconciles all stored evidence using the original rate; this may also correct old
rounding differences on that particular order. No other orders are backfilled.

## State contract

| Existing state | Partial cancellation | Full cancellation |
| --- | --- | --- |
| PENDING | PENDING, effective amount | CANCELLED, zero |
| CONFIRMED (unpaid) | CONFIRMED, reduced effective amount | CANCELLED, zero |
| CANCELLED | Duplicate events do nothing; new evidence is reconciled | CANCELLED, zero |
| PAID | PAID, paid amount preserved | PAID, paid amount preserved |

`confirmed_at` is never cleared. New PURCHASE events for settled rewards (including
previously confirmed CANCELLED rows) are skipped with `settled_purchase_requires_review`;
operators must review these rather than increasing settled principal. Cancellations
still proceed. History-less manual rewards require a complete matching PENDING
purchase baseline as before; settled history-less records require manual review.

For PAID, `amount_sats` remains the paid principal. The cancellation history and
adjustment describe effective entitlement; `paid_cancellation_loss_sats` is the
nonnegative difference between paid principal and effective entitlement. This is
an absolute total, not an increment, so replay cannot duplicate the loss.
There is no transfer, clawback, cross-reward deduction or payout implementation.
PAID is never made payable again. Future payout code must check CONFIRMED and
unpaid state under locks; dashboard lifetime totals are not a payment ledger.
The production status type and any payout integrations must be reviewed before
using PAID. Tests explicitly add PAID to an isolated schema, not the live enum.

## Retained cancellations

`coupang_cancellation_inbox` stores normalized CANCEL payloads under the unchanged
deterministic event_key, plus order_id, received_at, matched_user_id, resolved_at
and reward_id. It does not store credentials. Exact duplicates do not add rows.
Conflicting attribution for the same key fails closed instead of overwriting it.
Known member attribution is retained even when the purchase has not arrived;
later channel reassignment cannot silently transfer that evidence to another user.
Unknown attribution is retained without assigning a reward to any user.

Unresolved evidence is merged whenever that order next appears in a successful
sync request, regardless of the evidence's date. A later purchase-only batch can
therefore recover an older retained cancellation. Empty/unrelated syncs do not
scan all outstanding orders. No expiry or automatic purge is configured: unresolved
and resolved evidence is retained until an explicitly reviewed retention policy.

If mapping is still missing, evidence remains unresolved and the usual skipped
reason is returned. Conflicts or over-cancellation roll back the entire batch,
including new inbox inserts; failures must be investigated/retried. The inbox is
not a separate durable failed-request log. Previously committed evidence survives.

RLS is enabled, ordinary roles have no table privileges/policies, and service_role
has read access for diagnostics. Writes occur only through the admin-checked RPC.
Do not expose the table or service credentials through frontend APIs.

## Operator diagnostics (read-only; do not auto-run)

```sql
select order_id, count(*) as unresolved_events, min(received_at) as first_seen
from public.coupang_cancellation_inbox
where resolved_at is null group by order_id order by first_seen;

select source_txn_key, status, amount_sats, cancellation_sats_adjustment,
       paid_cancellation_loss_sats, cancellation_status, confirmed_at
from public.rewards
where source_type='SHOPPING' and merchant='COUPANG'
  and (cancellation_status is not null or paid_cancellation_loss_sats > 0);
```

Do not automatically confirm an order with unresolved inbox evidence. This
prerequisite is documented only; the 60-day confirmation job is NOT implemented.
Missing attribution and channel reuse before first observation cannot be proven
historically by the existing profiles mapping: operator review remains necessary.

## Review and deployment checklist

1. Back up rewards, rewards_history and the current RPC definition. Review live
   constraints (zero sats must be allowed), RLS, status type, triggers, migration
   history and any code consuming history sums. Do not run migrations blindly.
2. Pause concurrent sync calls during the approved maintenance window. Apply only
   the new migration after its prerequisites, using the normal reviewed process.
3. Verify RPC signature/permissions and evidence-table access as anon/authenticated.
4. Verify representative normal orders and attendance rows did not change. Review
   unresolved evidence and losses after the next explicitly authorized sync.
5. Before automatic confirmation, investigate unresolved/failed batches and stale
   report coverage. No final partner-settlement condition is introduced here.

Rollback: if application fails, the migration transaction rolls back. If it was
committed, pause sync and retain all new evidence/columns. A reviewed forward fix
is preferred. Restoring only the previous RPC is unsafe after new cancellations
have been processed: it ignores adjustments and reintroduces settled-state bugs.
Do not re-run an old migration, drop evidence, or reset balances as a rollback.

## Tests and limitations

Run `node --test tests/coupang-cancellation-safety.test.cjs`,
`node tests/coupang-reward-sync.test.cjs` and `npm test` locally.
PGlite executes the actual migration/RPC with synthetic fixtures. Provider HTTP
responses are mocked in the integration test. Live Postgres roles, triggers,
concurrent payout transactions and production API responses are not exercised.

Existing event keys still cannot distinguish two genuinely identical provider
events on the same date. Product-level provider reconciliation, cancellation
corrections/removals, long-gap report recovery and a payout ledger remain outside
this change. The existing seven-day fetch window cannot recover reports it never
observed. An unresolved event is not resolved by guessing a member or purchase.
