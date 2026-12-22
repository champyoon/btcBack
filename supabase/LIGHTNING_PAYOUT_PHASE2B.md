# Lightning payout Phase 2B local verification

Run `node --test tests/payout-dispatch.test.mjs tests/payout-client.test.cjs` and `npm.cmd test`. The tests
use PGlite with synthetic Phase 1 fixture data and policy, signed synthetic
invoices, fake HTTP responses and a mock sender. No network, wallet or operating
DB credentials are needed for these tests. PGlite serializes transactions. The
two-member test overlaps requests and exercises the stale generation guard,
but does not demonstrate PostgreSQL backend lock behavior.

## Server contract

The Node 22 Fetch handler factory in `server/payout/handler.mjs` has no public
listener or live payment adapter. Both dispatch and reconciliation reject the
remote Supabase adapter, production mode and non-test processes. The browser
has no configured endpoint. Only the intercepted browser test sets a mock path.
Live integration would require reviewed code changes, including a trusted
server route with `db: supabase(env)`, `readWallet: walletReader(env)`,
a server-only Map of approved domain to compressed mainnet payee public key,
a positive bigint fee cap in msats, and a separately approved adapter.
The existing read-only connection is only for checking funds. No provider
or fee policy defaults are configured. Never send internal exceptions,
authorization headers, wallet balance, addresses or invoices to logs.

Accept POST with a member bearer and exactly three JSON fields
`amount_sats` (decimal string), `lightning_address` and `idempotency_key` (UUID).
Preserve the UUID across retries. Member responses are safe Korean messages.
Within one browser tab the client retains the UUID under a digest of the
member, quantity and address, including after refresh. It never saves the
address or token. Before launch add an explicit new-intent flow for a second
identical withdrawal after terminal confirmation, and cross-tab recovery.
Auth verifies the bearer, and the Phase 1 balance RPC verifies membership.
Only trusted server calls may pass the verified user ID to service-role RPCs.
Use a server-side request size limit, per-user throttling before external calls,
and origin controls before exposing a route.

The resolver restricts HTTPS callbacks to the approved origin, rejects redirects,
pins public IPv4 DNS results for TLS, and requires a matching metadata identifier,
metadata hash, payee key, amount, network and expiry. This intentionally excludes
IPv6-only providers, cross-domain callbacks, rotating unregistered keys and
providers without the required metadata. Validate actual provider compatibility
and egress controls separately. Never derive the trusted key from the invoice.

## Migration review

Only `202612120001_payout_dispatch.sql` follows installed Phase 1. It revokes
member EXECUTE on reserve_payout and calls it as owner inside a service-only
transaction scoped to the authenticated identity. It does not change policy,
existing reward data, cron, or any cancellation migration. Do not bulk push.
Review role inheritance and schema cache with an isolated PostgREST instance.
Test simultaneous service RPCs on independent PostgreSQL connections before
activation. Keep rows append-only. The wallet snapshot generation is the count
of retained payouts, so deleting rows would invalidate the concurrency model.

The global advisory lock is held only for DB work. Any unresolved payout
blocks fresh dispatch for the entire wallet. A changed generation rejects
stale wallet reads even after another payout completes. This serializes BTCBack
requests, but outside wallet spending and routing liquidity can still cause
failure. A separate wallet with restricted spending limits is recommended.
The future adapter must enforce the same fee ceiling and verify provider limits.
The balance precheck alone cannot guarantee payment.

## Recovery

1. The service-only payout_dispatch_snapshot RPC reserves funds first. While
   RESERVED, check the wallet and resolve the invoice. Preflight failures use
   cancel_reserved_payout only before a claim. An orphan RESERVED request
   requires operator review and that same RPC if still unsent. A local-only
   prepare step builds an unsent request. Atomically bind its unique event ID
   and payment hash and persist SENDING before sending.
   Only the transaction returning a new dispatch ID authorizes one send.
2. Verify wallet responses against the original hash. Success needs a matching
   preimage. Mark FAILED only for conclusive nonpayment. An adapter must never
   assert definitelyUnpaid for a timeout, transient error or missing lookup.
3. A lost DB response may leave SENDING. UNKNOWN and SENDING both retain funds.
   A trusted operator should read the matching attempt, check the wallet's
   outgoing payment record and invoke reconcileAttempt with a verified lookup
   adapter. Missing or ambiguous evidence leaves the hold. Never create a new
   invoice, resend the same invoice or cancel an attempted payout automatically.
   Escalate inconclusive evidence to manual reconciliation. No public recovery
   endpoint or scheduled worker exists.
4. Before live use verify payment direction, authenticated relay event identity,
   wallet capability and budget, signed request-to-invoice binding, fee accounting,
   external spend, late reward reversals, and recovery after process crashes.
   The send-capable NWC connection and hosted endpoint require separate approval.

The mock transport in server/payout/nwc.mjs models get_info, get_balance,
pay_invoice and lookup_invoice. Its synthetic event ID is not a signed Nostr
event. The NIP-47 method inventory is documented at
https://github.com/getAlby/hub and https://github.com/nostr-protocol/nips/blob/master/47.md.
No live capability check was made. Unknown relay errors retain funds even when
the remote error suggests failure. Mock rejection before transmission is local
evidence. Outgoing settled lookup requires matching hash and preimage.
