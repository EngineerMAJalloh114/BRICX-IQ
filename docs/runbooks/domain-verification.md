# Runbook: e-mail domain verification

An organisation proves it controls an e-mail domain with a DNS TXT record; the worker then writes the domain to the global directory, so `GET /v1/directory/resolve?email_domain=` routes its members to the organisation's cell (P6-06d, ADR 0086). Until a domain is verified, members sign in by organisation slug.

## The record

`POST /v1/domains {"domain": "example.com"}` answers 201 with `recordName` and `recordValue`:

```
_bricx-verification.example.com.  TXT  "bricx-verification=<43-character token>"
```

- Exact domain only: `example.com` does not cover `eu.example.com`, which needs its own claim.
- Both configured resolvers (`DNS_RESOLVERS`) must return the exact value, case included. One resolver alone leaves the claim pending.
- The token is shown only in the claim response. It is never logged, audited or put on the outbox. The idempotency store keeps the response for 24 h (ADR 0086 R4).
- A pending claim expires 7 days after it was made (`failed/expired`). Make a new claim for a new token.

## States

| status | reason | what happens next |
|---|---|---|
| pending | | checked 1 min, 5 min, 15 min, 1 h, 3 h and 6 h after the claim, then every 12 h until expiry; `POST /v1/domains/:id/check` asks now (60 s cooldown, 30 a day) |
| verified | | in the directory; re-checked every 7 days (a transient answer retries after 1 h) |
| failed | `expired` | 7 days passed without both resolvers seeing the token |
| failed | `held_elsewhere` | another organisation verified the domain first |
| failed | `org_archived` | the organisation was archived while pending |
| released | `removed_by_admin`, `reverification_failed`, `org_archived` | the directory row is removed by the worker |

Re-verification: only scheduled checks with a definitive answer (no record, NXDOMAIN) count. A domain is released after 3 such failures spanning at least 14 days. A transient answer (SERVFAIL, timeout) never counts; a success clears the count; a manual check never counts.

## A domain held by another organisation

The first organisation to verify holds the domain. A later claimant sees `failed/held_elsewhere` and is never told who holds it.

1. Ask the claimant for proof of control (they can publish a TXT value you give them).
2. Contact the holder through its owner. If the holder agrees, its administrator removes the domain (`DELETE /v1/domains/:id`). The worker releases the directory row through its release job, or at the latest at the next 1-minute sweep.
3. The claimant then makes a new claim.
4. If the holder cannot be reached and the claimant proves control, the holder's re-checks fail once the record changes, and the domain is released after 3 definitive failures spanning 14 days. A faster release is an operator release (below), with the owner's written approval.

Resolve 200 answers are cached for one day (`public, max-age=86400`), so a released domain may route to the old cell for up to a day. Routing only picks a cell; sign-in still needs a membership there.

## Operator release

Only with the owner's written approval, recorded in the incident or support ticket. Run in the directory database as `directory_owner`, never as the worker's role:

```sql
SELECT directory.release_domain('example.com', '<holder org id>');
```

It removes only the row held by that organisation and answers `released` or `not_held`. Then end the cell claim through the API (`DELETE /v1/domains/:id` as the holder's administrator), so the cell record and audit chain agree; an operator release alone leaves the cell claim `verified` until its next re-check fails.

## Worker

- Queue `domains`: one job at a time, at most one a second, shared by checks, releases and the 60 s sweep (a sweep is one job and settles up to 50 due claims, 5 at a time).
- The consumer starts only when `DNS_RESOLVERS` and `DIRECTORY_DOMAIN_DATABASE_URL` are both set; otherwise claims stay pending and `worker.started` logs `domainSweepEveryMs: null`.
- `domain.checked`, `domain.release` and `domain.sweep` lines carry ids and outcomes, never a token or a domain.
- Directory down: the check fails and is retried; the claim stays pending with nothing counted.
- Credentials: `DIRECTORY_DOMAIN_DATABASE_URL` is the `directory_domain_writer` role (EXECUTE on the two functions only). Production gets its own credential in P13-01.
