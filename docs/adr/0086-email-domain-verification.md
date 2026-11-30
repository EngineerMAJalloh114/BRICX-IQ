# 0086. E-mail domain verification

- Status: Accepted
- Date: 2026-11-18
- Deciders: Mohamed Abass Jalloh
- Source: ROADMAP P6-06d (moved from P6-06 by the owner 2026-11-10; owner condition C3 of P6-01 and C6 and answer Q8 of 2026-11-11); task plan approved by the architect and the owner 2026-11-16 09:49Z with rulings D1–D10, DW13–DW15, conditions 1–10 and P6-08; card answers 2026-11-16 (error codes `email_domain.*`; the worker wiring fix as a separate PR, #97); architect decisions 1 and 2 of 2026-11-18 15:48Z; test diff approved 2026-11-18 17:12Z with conditions 1–4 and the auditor backfill (card, 17:59Z). Amends ADR 0071 (directory), 0081 (`app.mfa_admin_keys()`) and 0072 (organisation archive); ADR 0054 (RLS), 0055 (audit), 0056 (outbox), 0057 (errors and idempotency), 0080 (rate limits)

## Context

ADR 0071 gave the global directory a table `directory.org_email_domains` so `GET /v1/directory/resolve?email_domain=` can send a member to their organisation's cell, and ruled (C3) that no domain is written there until it is verified. Until this task nothing wrote it, and members signed in by organisation slug only.

A domain is routing data, nothing more: a verified domain picks a cell, and sign-in still needs a membership in that cell.

## Decision

### D1. What an organisation can do

An administrator claims an e-mail domain, publishes one DNS TXT record and the worker verifies it. Only a verified domain is written to `directory.org_email_domains`. Verification grants nothing else: no auto-join, no member import, no sign-in policy (D10).

### D2. Normalisation and refusal (DW1, condition 4)

One normaliser, `normaliseDomain()` in `@bricx/db/domains`, used by the API, the worker and the resolve route: the input is bounded (253 characters) before any work; one trailing dot is stripped; IDN to punycode with `node:url` `domainToASCII` (UTS 46); lower case. Refused before any DNS query: empty, non-string, IP literals (v4, v6, bracketed), URL syntax, ports, user parts, wildcards, a single label, `a..b`, a leading dot, a label over 63 characters, an underscore, invalid punycode, more than 232 characters (so `_bricx-verification.<domain>` fits in 253), and reserved or internal suffixes (`localhost`, `local`, `internal`, `test`, `example`, `invalid`, `onion`, `arpa`, `home.arpa`, `lan`, `corp`, `home`, `intranet`, `private`). Exact domain only: no subdomain matching anywhere (C6). Refusals never echo the input.

The free-mail denylist (ruling D2) is one hand-written constant, `FREE_MAIL_DOMAINS` in `@bricx/db/free-mail-domains` (our own text, no third-party list); directory migration 0001 seeds `directory.blocked_domains` from it and a test proves the table equals the constant row for row; the API checks the constant. A free-mail domain is refused exactly; its subdomains are ordinary domains.

### D3. Token and record

The token is 32 CSPRNG bytes, base64url (43 characters), made by the API at claim time and stored plain: it is published in public DNS by design, so a hash protects nothing; reading it needs `org.domain.read`. The record is TXT at `_bricx-verification.<domain>` with the value `bricx-verification=<token>`. A match is exact and case-sensitive against one whole TXT record, its chunks joined; other records are ignored. At most 50 records and 4 KB are read from an answer.

### D4. Resolvers (ruling D3)

`DNS_RESOLVERS` holds two to four DISTINCT IP addresses (optional port outside production). Production requires it and refuses a port and any loopback, private, link-local or unspecified address. Each check asks every resolver through `node:dns/promises` `Resolver` (built in; no dependency). A claim is present only if every resolver sees the token; absent only if every resolver answers definitively without it (NXDOMAIN, no data, other records); anything else (SERVFAIL, REFUSED, timeout, disagreement) is transient. node:dns validates no DNSSEC; agreement of two independent resolvers is the mitigation (residual R2).

### D5. Data

Cell migration 0016 (forward-only, expand only):

- `bricx.org_domains`: id, org, domain, token, author, created, `expires_at`, status (`pending`, `verified`, `failed`, `removed`, `released`), closed `end_reason` (`expired`, `held_elsewhere`, `removed_by_admin`, `reverification_failed`, `org_archived`), the check bookkeeping (`next_check_at`, `last_checked_at`, `scheduled_checks`, manual-check counters, `failed_checks`, `first_failed_at`), `verified_at`, `ended_at`, `release_pending`. CHECKs tie each status to its columns. One open claim per org and domain (partial unique index, 23505 → 409); the same domain may be pending in several orgs (DW15). FORCE RLS on resource `org.domain`; `bricx_app` has SELECT, INSERT and UPDATE of the bookkeeping columns only (never id, org, domain, token, author, created or expiry); DELETE stays granted under the no-DELETE-policy pattern (ADR 0054) and matches no row.
- Guard trigger `org_domains_guard` (P606E, every role, the superuser included): identity never changes; status moves forward only (pending → verified | failed | removed; verified → removed | released; nothing back); `failed/expired` only once the transaction's start has reached `expires_at`, and a pending claim at its `expires_at` can no longer be verified (the database clock decides the boundary); an ended claim changes only `release_pending`.
- `app.domains_due(limit)` for `bricx_relay`: due checks, due re-checks and owed releases of every org, ids and kind only, at most 100 rows. It writes nothing.
- `app.mfa_admin_keys()` gains `org.domain.manage.org` (ADR 0081 rule).
- Backfill (architect condition 3, ruling 4d; the 0013 pattern): every open auditor role of an existing organisation gains `org.domain.read.org`, through a temporary `bricx_owner` INSERT policy that allows only that key on an open auditor role and is dropped in the same migration. Archived auditor roles and roles already holding the key are untouched; a rerun adds nothing.
- Not synced: no PowerSync stream (P8-02 decides).

Directory migration 0001: `directory.blocked_domains` (FORCE RLS, `directory_owner` only) and two definer functions owned by `directory_owner` with a pinned `search_path`, no dynamic SQL and no PUBLIC execute:

- `directory.claim_domain(domain, org)` → `claimed`, `already_yours` (idempotent retry) or `held_elsewhere` (never the holder's id). A blocked domain is P6002 and never written; an unknown org 23503; a malformed domain 23514.
- `directory.release_domain(domain, org)` → `released` or `not_held`; it deletes only the row held by that org.

Role `directory_domain_writer` (LOGIN, NOINHERIT, no superuser, BYPASSRLS, CREATEDB or CREATEROLE): EXECUTE on those two functions only, no table privilege anywhere in the directory, no connect to a cell database (C6). The worker reaches it through `DIRECTORY_DOMAIN_DATABASE_URL`; production requires both keys; without them the domains consumer does not start (fail closed: claims stay pending, releases stay owed). Its own production credential is a P13-01 Also line.

### D6. Permissions (ruling D6, ruling 4d)

New resource `org.domain` with `read` and `manage`, org scope only. `org.domain.manage` is an admin key: it is in `MFA_ADMIN_PERMISSIONS` and `app.mfa_admin_keys()`, so a write needs `acr` `mfa` (401 `permission.step_up_required`), not a fresh authentication (the DNS record is the proof). The owner holds both through the system owner role; the auditor holds `org.domain.read` because it holds every read (ruling 4d); no other system role holds either; there is no separate administrator system role. External members never hold either (`EXTERNAL_ORG_DENIED`).

### D7. API (module `domains`, from `_template`; rate-limit class `auth_adjacent`)

- `POST /v1/domains {domain}` (`org.domain.manage`, `@Idempotent()`): 201 with the claim, `recordName`, `recordValue`, `expiresAt` (7 days, D8) and the first check a minute later; audited `org.domain.claimed` with the domain, never the token. 422 at `domain` for a malformed domain; 409 `email_domain.not_allowed` (free-mail or reserved), `email_domain.duplicate` (open claim in this org), `email_domain.limit_reached` (20 verified or 5 pending); 429 `email_domain.claim_quota` with `Retry-After` (20 created in a rolling 24 h, every status counting). Due pending claims of the org are expired first, as `system`. The idempotency store keeps the response, domain and token included, for its 24 h (residual R4).
- `GET /v1/domains` (open claims and claims ended in the last 30 days, newest first, at most 100) and `GET /v1/domains/:id` (`org.domain.read`; another org's claim is 404); both show `lastCheckedAt`, `nextCheckAt` and `failedChecks`.
- `POST /v1/domains/:id/check` (`org.domain.manage`): 202 and one `domains.check` outbox row; 60 s cooldown and 30 manual checks a day per claim (429 `rate_limited` with `Retry-After`); an ended claim is 409.
- `DELETE /v1/domains/:id` (`org.domain.manage`): 204; an open claim ends `removed/removed_by_admin`, audited, and owes a release; an ended claim writes nothing.
- Organisation archive (ADR 0072) ends every open claim in the archive transaction (`org_archived`: pending → failed, verified → released), one audit event and one release row each, through a `DOMAIN_ENDER` token so the organisations module never imports the domains module (rule 13).
- `GET /v1/directory/resolve?email_domain=` normalises an IDN to punycode; ASCII input is read exactly as before (condition 6).
- Error codes `email_domain.*` (card 2026-11-16: `errors:domain.*` belongs to `@bricx/domain`), with en, fr and ar keys (fr and ar machine-drafted).

### D8. Schedule and expiry (rulings D4, D8, DW13)

A pending claim lives 7 days. Scheduled checks run 1 min, 5 min, 15 min, 1 h, 3 h and 6 h after creation, then every 12 h, never past `expires_at`. A verified domain is re-checked every 7 days. Only scheduled checks count: a definitive failure of a scheduled re-check adds one failure; 3 failures with at least 14 days since the first release the domain (`released/reverification_failed`); a success clears the count; a transient answer retries in an hour and counts nothing; a manual check never counts a failure or moves a schedule.

### D9. The worker (queue `domains`)

Jobs: `domains.check` (manual) and `domains.release`, both ids only (`domainId`, `createdBy`), written by the API through the outbox; `domains.sweep`, one BullMQ job scheduler every minute, reads `app.domains_due()` (at most 50 claims per run, settled 5 at a time, going on past a failure) so a lost job only delays.

Concurrency and limit (architect decision 2): the Worker runs one job at a time under a BullMQ limiter of one job per second for the whole queue, shared by checks, releases and the sweep. A sweep is one job, whatever the claims it settles. A limited job waits; it is never dropped.

A check (condition 2, DW14):

1. Read the claim (no lock). A pending claim the database clock has expired skips the lookup.
2. The TXT lookup, outside any transaction.
3. One cell transaction: the transaction-scoped advisory lock on (org, domain), the claim re-read `FOR UPDATE`, then the database clock read with `clock_timestamp()` (architect decision 1, below), then the state machine: an ended claim owes a release (queued once); a pending claim at or past its expiry ends `failed/expired`; pending and present calls `directory.claim_domain()` on the writer's own connection inside this transaction: `claimed` or `already_yours` → verified, `held_elsewhere` → `failed/held_elsewhere` (no release owed, no org named); the verified rules of D8. Every end writes one audit event (as `system`) and, where a directory row may exist, one `domains.release` row.

Claim step clock (architect decision 1, 2026-11-18). After the (org, domain) advisory lock and the FOR UPDATE re-read, and before any directory call, the worker reads the database clock with `clock_timestamp()`. A pending claim whose `expires_at` is at or before that instant ends `failed/expired` and `claim_domain()` is never called. A claim open at that instant completes (verified or held_elsewhere), even if `expires_at` passes before the commit. Guard P606E judges an end by the transaction's start; when the lock wait crossed `expires_at`, the transaction that saw it writes nothing and a second transaction, begun after `expires_at`, ends the claim.

Two databases, no shared transaction (R1): the directory write happens inside the cell transaction, on its own connection and its own short directory transaction. A crash after the directory commit and before the cell commit leaves the claim pending; the next check gets `already_yours` and verifies it. A directory that is unavailable or times out makes the check reject: the claim stays pending with nothing counted, audited, queued or held. The directory call is bounded (pool 5, statement 3 s, query 5 s, connect 2 s), so a cell row is held `FOR UPDATE` for about 22 s at worst. A directory transaction may run inside a cell `withTx()`; a cell or relay transaction never runs inside a directory one, and a directory one never inside another (nesting guards in `@bricx/db/database`).

A release takes the same lock, does nothing unless a release is owed, and is skipped (the debt cleared) while any open claim of the org holds the domain (condition 3); otherwise `directory.release_domain()` removes only the org's own row and `org.domain.directory_released` is audited when a row went.

Logs carry ids, outcomes, counts and SQLSTATEs only, never the domain or the token.

### D10. Contest (ruling D5)

The first organisation to verify holds the domain (the directory's primary key). A later claimant ends `failed/held_elsewhere` and is never told who holds it; its pending claim never blocked the holder (DW15). A transfer between organisations is operator work (`docs/runbooks/domain-verification.md`) after the holder released it or both parties agree.

### D11. Cache (ruling D9)

A released domain may still route for up to one day from caches: a resolve 200 is `public, max-age=86400` (ADR 0071 D5). Accepted: routing only picks a cell, and sign-in still needs a membership there. A resolve 404 is `public, max-age=60`, so a newly verified domain routes within a minute.

### D12. Audit events (cell chain; ids, the domain and closed reasons, never the token)

`org.domain.claimed`, `org.domain.verified`, `org.domain.failed` (expired, held_elsewhere, org_archived), `org.domain.removed` (admin), `org.domain.released` (reverification_failed, org_archived), `org.domain.directory_released` (the directory row went). Manual checks are not audited (counters on the row). The directory keeps no audit chain (ADR 0071 D4).

## Disclosures for architect review

- The oversized-answer bound is tested at unit level only (`packages/db/test/domains.test.ts`, "bounds: only the first 50 records and 4 KB are read"): we bound what we read, not what the resolver downloads (architect condition 1).
- DW5 proves the contest at worker level with two real cell databases and one directory, resolve going through the directory reader; no second API instance boots. P6-08 covers that (architect condition 1).
- The normaliser lives in `packages/db` (`@bricx/db/domains`), not `apps/api` as the plan said, so the worker and the resolve route share it without importing the API.
- The cell transaction holds the claim `FOR UPDATE` while the directory claim runs (DW14); the bounds in D9 cap the hold at about 22 s; the API's statement timeout is 30 s, so an API write on the same row waits rather than fails.
- Peak demand on the worker's app pool (10) is 8: the sweep's 5 concurrent checks (each holds one connection at a time) plus access, invitations and memberships at one each.
- Three outbox topics have no worker consumer, pinned by `apps/worker/test/boot-consumers.test.ts`: `system.ping` (the pipeline probe), `template_items.created` (never written) and `sync.revoke` (P8-02).
- Bootstrap change: existing local volumes need `pnpm dev:reset` (the new directory role).

## Done-when and their tests

DW1–DW15 are listed in ROADMAP P6-06d with the file and test that proves each; every suite was red before its implementation commit (the tests commit of this PR).

## Threats

| Threat | Control |
|---|---|
| Routing someone else's domain (S, E) | DNS TXT proof through two independent resolvers; exact, case-sensitive match; first verifier holds |
| Free-mail or reserved domains routed (E) | One denylist constant, checked by the API and refused by `claim_domain()` (P6002); reserved suffixes refused before any query |
| SSRF through the lookup (I, E) | No HTTP, no customer-chosen resolver, port or record type; the query name is built only from the normalised domain; IP literals and internal suffixes never reach a resolver (zero queries, tested); resolvers from config only, public in production; network egress control is a P13-01 Also line |
| Directory tampering by the worker (T, E) | `directory_domain_writer` executes the two functions only; no table right; release removes only the caller org's row |
| Enumeration of holders (I) | `held_elsewhere` names no org; resolve already reveals a verified domain's cell by design (ADR 0071 C5) |
| Abuse and cost (D) | Count limits, the 24 h quota, the manual cooldown and cap, the `auth_adjacent` rate limit, the queue limiter |
| Token leakage (I) | Never in audit payloads, outbox payloads or logs (tested); it is public in DNS by design |
| Stale routing after release (I) | One-day cache accepted (D11); sign-in still needs a membership |

## Residuals (accepted)

- R1 Two databases without a shared transaction: a crash between them is retried as above; a release crash leaves a routing row until the sweep retries.
- R2 No DNSSEC validation in node:dns; two resolvers must agree.
- R3 One-day cache after release (D11).
- R4 A domain name can be personal data (a one-person domain). It lives in the append-only audit chain and, for 24 h, in the idempotency store with the token; erasure follows the P14-05 decision (pending.md). P13-01 carries a legal-review line.
- R5 The worker holds a second database credential; until P13-01 it is a dev and test URL only.

## Consequences

- Members of a verified domain can be routed by e-mail address; nothing else changes for them.
- Administrators must leave the TXT record in place, or the domain is released after 14 days of failed re-checks.
- The worker needs two more settings in production and a directory credential (P13-01).

## Alternatives considered

- An HTTP `.well-known` file: rejected; fetching a customer-named host is the SSRF path.
- The system resolver only: rejected; one poisoned or spoofed answer would verify.
- A third-party free-mail list: rejected for now; licence, notice and refresh work for little gain.
- Verify once, keep forever: rejected (ruling D4); a domain that changes hands would keep routing.
- Automatic takeover when the holder's record disappears: rejected (ruling D5); release first, then claim.
- A Public Suffix List dependency: rejected; the DNS proof already stops claiming a suffix you do not control, and C6 forbids subdomain matching.
- A shorter resolve cache for domain answers: rejected (ruling D9).
