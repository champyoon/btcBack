# Alby Hub read-only NWC status

## Scope and architecture

Local implementation only. No deployment, wallet connection or payment was performed.
`alby-wallet-status/index.ts` is the Deno entry; `handler.mjs` follows the existing
`coupang-clicks` Auth user + caller-RLS `admin_users` check. The gateway retains
the default JWT verification setting (no config override). No service-role key,
database write, frontend integration, reward mutation or scheduled job is added.
Only GET without query parameters is accepted; no browser CORS access is enabled.

`nwc.mjs` uses pinned nostr-tools 2.17.0 for Nostr signing, signature verification
and NIP-44 v2 encryption. One WSS connection sends only `get_info`, then
`get_balance`; each request has a fresh encrypted/signed event and correlated
subscription. Responses must be signed by the configured wallet and reference
the request and client. All sockets/subscriptions are closed on success/failure.
No generic NWC request endpoint, invoice creation or payment method is exposed.

## Secrets and local use (operator-run only)

Create a dedicated Alby Hub app connection allowing ONLY get_info/get_balance.
Do not reuse a payment-enabled connection. The URI is a bearer secret; Hub-side
permissions are essential even though this implementation cannot send payments.
Store `ALBY_NWC_URL` and `ALBY_NWC_ALLOWED_RELAY` in an ignored `.env.alby` file
or an external secret store, never frontend code, command history or logs.
The second value is the exact trusted WSS relay URL from the Hub configuration.
Verify that host is the intended public relay, not an internal/metadata endpoint.
The NWC URI may contain multiple relay parameters. Only the first URL matching
the normalized ALBY_NWC_ALLOWED_RELAY exactly is selected; other entries (including
malformed ones) are ignored, never connected to and never used as fallback.
Duplicate matching entries still create just one connection. A missing match
fails with nwc_configuration_invalid. The allowed URL must use WSS with no URL
credentials/query/fragment; paths must match, while a trailing root slash is normalized.
Do not paste secrets into tickets or this documentation. Existing .env.* ignore
rules cover the file; verify with `git check-ignore .env.alby` before use.

With an already prepared isolated local Supabase environment (do NOT reset or
bulk-apply this repository's held migrations), the operator may run:

```powershell
supabase functions serve alby-wallet-status --env-file .env.alby
# $adminJwt must be an authenticated administrator token for that local project.
Invoke-RestMethod -Uri 'http://127.0.0.1:54321/functions/v1/alby-wallet-status' -Headers @{ Authorization = "Bearer $adminJwt" }
```

Do not disable JWT verification or replace the JWT with an anon/service-role key.
The command makes real read-only relay requests if a real URI is configured.
No test here uses a real URI, live Hub or operational Supabase project.
Success returns connected=true, balance_msats and whole balance_sats as decimal
strings, and checked_at (server observation time). Fractional sats are truncated
for balance_sats; balance_msats retains them. Unsafe numeric balances are rejected.
This is the balance exposed to that NWC connection, not proof of total Hub funds,
payment routability or user payout entitlement. Status is a snapshot, not monitoring.

## Diagnostics

Errors expose only fixed error codes and stage; never raw relay/wallet errors,
URI, pubkeys, token, alias or lightning address. No raw error logging is added.

| Error | Meaning / next check |
| --- | --- |
| nwc_configuration_invalid (503) | Missing/malformed secret or relay allowlist mismatch |
| relay_connect_failed (502) | WebSocket handshake failed; inspect DNS/TLS/firewall/relay availability locally |
| relay_connect_timeout (504) | Relay did not open within 10 seconds |
| relay_closed / relay_transport_failed (502) | Transport closed/failed during request |
| relay_auth_required (502) | Relay requires NIP-42; not supported here |
| relay_publish_rejected / relay_subscription_rejected (502) | Relay explicitly refused publish/subscription |
| wallet_response_timeout (504) | No valid correlated wallet reply within 10 seconds; Hub offline, wrong/revoked connection or encryption incompatibility are possible, not proven |
| wallet_permission_denied (502) | Hub rejected app permission/connection |
| wallet_method_unsupported / wallet_encryption_unsupported (502) | Hub cannot serve requested read method or NIP-44 v2 |
| wallet_response_invalid (502) | Invalid ciphertext/schema/balance |
| wallet_rate_limited / wallet_internal_error / wallet_request_failed (502) | Wallet-reported error |

WebSocket APIs do not reliably distinguish DNS, certificate and HTTP handshake
causes; do not claim those specific causes from a generic error. NIP-04-only hubs,
multi-relay failover and NIP-42 are intentionally unsupported. No retry loop is added.
Each transport/read stage is bounded; Supabase Auth checks also have 10s timeouts.
Errors do not return stale balances or falsely assert the wallet is disconnected.
Admin access is checked per request; no role cache is used. Repeated admin calls
can consume relay resources; application rate limiting is not implemented yet.

## Verification

`node --test tests/alby-wallet-status.test.mjs` runs actual signature/encryption
with synthetic wallet keys and a mock WebSocket; Auth/DB reads are mocked.
`npm.cmd test` runs the existing regression suite too. No operating DB migration.
Deno/Supabase runtime and a real Hub handshake still need an approved smoke test.

References: https://github.com/nostr-protocol/nips/blob/master/47.md
and https://github.com/nbd-wtf/nostr-tools (pinned package, not custom cryptography).
