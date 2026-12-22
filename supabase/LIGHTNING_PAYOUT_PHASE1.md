# Lightning Payout Phase 1: reservations only

## Scope and prerequisites

This implementation does not send Bitcoin, resolve LNURL, create invoices, call
NWC, alter rewards, or change Sync/confirmation/attendance functions. No new Edge
Function or frontend is needed: authenticated PostgREST RPC uses the existing
Supabase session and `auth.uid()`.

The operator reported no historical manual Bitcoin payments, no legacy PAID
rewards, and no existing payout ledger. These are operator attestations, not a
live database inspection performed by this implementation. The read-only
`operations/payout_phase1_preflight.sql` remains the prerequisite inspection.
Before activation review existing reward/profile write ACLs, RLS and privileged
RPCs: members must not be able to forge CONFIRMED amounts or APPROVED status.

## Installation: separate approval required

The only new migration for this phase is:

`migrations/202612060001_payout_reservations.sql`

1. Back up and inspect the intended project's schema and migration history.
2. Confirm this file is unapplied and no payout objects already exist. Review
   the entire file, including its schema/type checks and legacy PAID guard.
3. Following explicit operating approval, apply **only this file** as `postgres`
   using the SQL Editor. It is transactional and has a 5-second lock timeout.
   Failure requires inspection, not bypassing guards. Record manual migration
   application in the project's established migration-tracking process.
4. Do not run `supabase db push` or bulk-apply pending migrations. In particular,
   the held cancellation-safety migration is not a prerequisite and must not be
   applied as part of this work.
5. Verify RPC privileges/RLS and run isolated multi-session PostgreSQL tests
   before production activation. No operating writes/tests are authorized by
   this document alone.

Installation leaves reservations **disabled**. `payout_policy` is a server-only
singleton, separate from the three ledger tables. Proposed conservative defaults
are minimum 1,000 sats, three active requests, and ten requests per rolling 24
hours. These are configurable launch limits, not changes to Reward policy.
An authorized operator must review those limits and explicitly record historical
payment clearance before enabling. The following is an example for a separately
approved activation, NOT an instruction executed by this task:

```sql
begin;
select pg_advisory_xact_lock(20261005, 1);
update public.payout_policy
set history_reviewed_at = now(), reservations_enabled = true
where singleton;
commit;
```

Disabling `reservations_enabled` blocks new requests, not balance reads or replay
of an existing key. It neither releases nor deletes existing reservations.

## Ledger and balances

- `payouts`: member, amount, lifecycle, per-member unique UUID idempotency key,
  SHA-256 request fingerprint, Lightning Address, future invoice/payment hash,
  timestamps. Terminal statuses require `completed_at`.
- `payout_allocations`: positive per-reward allocations; unique payout/reward
  pair. Multiple payouts may use different portions of a reward.
- `payout_attempts`: future execution/recovery records with unique NWC event ID,
  payment hash, fee in msats and safe machine error code. At most one unresolved
  attempt per payout. No attempt execution or payment finalizer exists yet.

Foreign keys restrict deletion; allocations are retained after cancellation.
Reward records and their rate/ownership metadata are never updated by these RPCs.

`available_sats = positive valid CONFIRMED sats - SUCCEEDED sats - reserved sats`

`reserved_sats = RESERVED + SENDING + UNKNOWN payout amounts`

`pending_sats = positive valid PENDING sats`

CANCELLED/PAID rewards and FULL cancellations are not funding sources. Partial
cancellation uses the reward's existing net amount. FAILED/CANCELLED payouts do
not consume funds, but Phase 1 exposes no generic status setter to declare a
payment failed. UNKNOWN never releases on timeout. SUCCEEDED remains consumed.

Balances and returned amounts are decimal strings to preserve bigint precision.
Inconsistent allocations, changed ownership, invalid funding status or funding
below already consumed allocations raise `payout_ledger_inconsistent`; the RPC
does not clamp a negative balance or allow another reservation.

## Authenticated calls

Reuse the existing authenticated Supabase client. Do not create another login
session, send a user ID, use service-role credentials in the browser, or convert
large sats values through JavaScript Number.

```js
await client.rpc('get_payout_balance');
await client.rpc('reserve_payout', {
  p_amount_sats: '1000',
  p_lightning_address: 'recipient@wallet.example',
  p_idempotency_key: requestId // UUID generated once per intended request
});
await client.from('payouts')
  .select('id,amount_sats,status,created_at,updated_at,completed_at')
  .order('created_at', { ascending: false }).limit(20);
```

Retry an uncertain reservation response with the **same** key and payload. The
same key returns the same payout identity and its current status; a changed
amount/address is rejected. Do not use a new key just because a response was lost.
Address normalization trims outer spaces and lowercases the domain only. Address
validation is syntactic ASCII validation, not proof the destination can receive.

Both member RPCs require an authenticated, non-anonymous APPROVED profile.
Coupang subId is irrelevant. Column grants plus own-row RLS expose only safe
payout status fields, not addresses, invoices, payment hashes, fingerprints,
attempts or allocations. Members cannot insert/update/delete ledger records.
SECURITY DEFINER functions have fixed empty `search_path` and restricted EXECUTE.

`cancel_reserved_payout(uuid)` is service-role-only and can release only RESERVED
requests with no invoice, payment hash or attempts. It is idempotent once
CANCELLED. It is not exposed through a public Edge endpoint. A request that may
have been sent must not be released by this RPC. The service role has ledger
SELECT, not direct table writes; privileged owner operations remain trusted.

## Atomicity and concurrency

Member RPCs acquire the existing `(20261005,1)` transaction advisory lock before
profile/reward locks. Reservation allocates oldest confirmed rewards first,
using creation time and UUID as stable ties. Balance validation, payout creation
and allocations happen in one transaction, with a final consistency check.
No network call occurs while holding a database lock. Only READ COMMITTED is
supported; other isolation levels are rejected to avoid stale snapshots.

All reservation writers must use these RPCs. The shared lock serializes with
existing Sync/confirmation, but it also serializes balance reads and all members'
reservations: acceptable for this MVP, a throughput limit later. Row constraints
alone cannot enforce aggregate allocations; restricted writes and RPC checks do.
DB owners can bypass these protections and must not manually edit the ledger.

## Tests and remaining gates

See [PostgreSQL verification procedure](PAYOUT_POSTGRES_VERIFICATION.md) for the
disposable fixture, independent-session commands, expected results and lock review.

```powershell
node --test tests/payout-reservations.test.cjs
npm.cmd test
git diff --check
```

Tests run actual new SQL/RPCs in isolated PGlite, with synthetic auth/member/reward
fixtures and real existing membership, Sync and confirmation migrations. No live
Supabase, Alby or Coupang request is made. Future lifecycle states are seeded by
the fixture owner to test balance semantics; they do not test a payment sender.

PGlite queues one connection and cannot prove real simultaneous-session safety.
The follow-up PostgreSQL 17.12 verification on 2026-12-06 used independent backend
connections and observed actual blocking for distinct/same keys, rollback, and
both lock orders with Sync/confirmation. See the linked verification procedure
for results and coverage limits; these tests use only synthetic local funds.

Production PostgREST schema-cache/role behavior and the actual live schema remain
unverified locally. Existing held cancellation changes require a separate payout
compatibility review: lowering/cancelling reserved or paid funding currently
blocks the affected member's balance/reservations and requires reconciliation.
This phase deliberately does not implement automatic recovery or payout UI.

## Phase 2

Add safe Lightning Address resolution (including SSRF defenses), invoice amount,
expiry/network/payment-hash validation, fee policy, server-only state transitions
and NWC execution outside DB transactions. Persist the intent before sending.
Reconcile unknown outcomes with the same payment identity before any retry;
never unlock ambiguous payments or blindly issue a new invoice. Atomically
finalize verified success/failure and retain allocations/attempt audit trails.
Review cancellation-versus-reserved/paid reconciliation before enabling real
payments. None of these payment capabilities are implemented in Phase 1.
