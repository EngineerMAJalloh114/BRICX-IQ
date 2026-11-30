# P6 Tenancy, region configuration, projects and sites: phase exit evidence report

Main at **81a6b4b** (P6-08 squash, PR #102, merged 2026-11-30 17:49Z). Node v24.22.2, pnpm 10.34.6, Docker 29.9.2. The report's own logs are in `/mnt/project-files/p6/exit/logs/` (every log carries `# run at`, `# HEAD` and a printed `exit=`), made by `/mnt/project-files/p6/exit/scripts/battery.sh` and `clean-clone.sh` (sha256 in `scripts.sha256`, written before the run). Each task's proofs are under `/mnt/project-files/p6/<task>/proofs.md`. Test names below were read from each task's final head with `scripts/testname.py` (the `it`/`test` at the file:line its proofs cite).

The P6 exit is **not ticked** in ROADMAP.md: the owner approves it ("Exit criteria P6: two orgs in two cells fully isolated; effective-config resolver tested for every overridable field; `pnpm db:seed` run twice is idempotent; a new developer goes from clone to running API health check with `pnpm i && pnpm dev:up && pnpm db:migrate && pnpm db:seed` (ADR 0040)", ROADMAP.md:558).

## 0. Found while making this report

**No blocker.** Every check in the battery and every exit criterion is green on main 81a6b4b, and the CI run on main is green (§4). Three things to know:

1. The first battery run (18:00Z) lost the container's Docker daemon after the unit checks, so Semgrep and the integration suites could not start (`docker pull … failed 3 times`). It was stopped, Docker restarted (29.9.2), and the whole battery and the clean clone were run again from the start; every number below is from that second run. The first run's logs are kept in `logs-run1-docker-down/`.
2. `pnpm i18n:check` in the battery came from the turbo cache, so it was run again with `--force` (`logs/i18n-check-force.log`).
3. P6 is the first phase exit under ROADMAP rule 5 (the ADR 0079 security gate), which the outline did not list. §5 covers it and records a gap: the ASVS tracker was never updated by the P6 security tasks.

## 1. Tasks

Approval = the task plan's approval (owner, with the rulings and conditions named in its PROGRESS row); 🔒 tasks also list the architect review recorded in the thread. Every PR was merged by the owner (squash). CI = all six checks (install, pr-title, security, verify, integration, new-module) green on the final head; raw check runs in `logs/github/checks-pr-<N>.json`.

| Task | PR → squash on main (merged) | Final head, CI run | Approval | Sabotages (all caught) | ADR |
|---|---|---|---|---|---|
| P6-01 Global directory 🌍 | #80 → 3fb9cce (11-06 16:10Z) | 7d9a817, 42246998516 | plan 11-06 11:37Z (D1–D8, C1–C7); owner amendment 15:50Z | in-suite sabotage tests (migrator, role matrix, `resolveCell` gen control) | 0071 |
| P6-02 Organizations 🔒 | #81 → 4728918 (11-07 12:07Z) | 04bdd1a, 42297774325 | plan 11-06 16:51Z (D11–D17, C1–C4); architect ruling 11-06 21:32Z (approved, stamp commit) | S1–S4 | 0072 |
| P6-03 Region configuration | #82 → 24dacbd (11-07 13:56Z) | 5ab75fe, 42377095860 | plan 11-07 12:26Z (D8–D14, C1–C4); architect ruling 13:26Z | S1–S5 (S3 a backstop control) + 12 in-suite resolver sabotages | 0073 |
| P6-04 Adapter registry | #83 → 9b2f723 (11-08 02:10Z) | eb0958c, 42435654667 | plan 11-07 14:19Z (D6–D15, C1–C5); architect ruling 11-08 01:43Z | S1–S10 | 0074 |
| P6-05 Projects & sites 🔒 | #84 → f3c940a (11-08 10:13Z) | 1d9f717, 42468743188 | plan 11-08 02:51Z (C1–C9); architect ruling 11-08 09:46Z | 5 (FK, area CHECK, NOT VALID FK, site key, C1 lock) | 0075 |
| P6-05b Seed & fixtures | #85 → f397af9 (11-09 10:16Z) | 566a347, 42593535357 | plan 11-09 08:55Z (calls 1–6, conditions 1–6) | S1–S4 | 0076 |
| P6-05c Scale and security programme (docs) | #86 → f3b3ec5 (11-09 11:17Z) | 09cf0be, 42605996488 | owner-named docs task | — (docs only) | 0078, 0079 |
| P6-05d Rate limiting 🔒 | #87 → f3c7d58 (11-09 12:40Z) | fc0929f, 42616295605 | plan 11-09 11:33Z (C1–C8); no architect review recorded in the thread | S1–S7 | 0080 |
| P6-05e Keycloak hardening 🔒 | #88 → e436503 (11-09 17:32Z) | deb69f8, 42658492359 | plan 11-09 14:59Z (Q1–Q5, C1–C8); no architect review recorded in the thread | S1–S6 | 0081 |
| P6-05f Capability alignment (docs) | #89 → 68c663b (11-10 09:57Z) | e4df6eb, 42790922113 | owner-named docs task | — (docs only) | 0082 |
| P6-06 Secure invitations 🔒 | #90 → fabdc5b (11-10 16:42Z) | 15ee680, 42850496693 | plan 11-10 10:28Z (G1–G10, C1–C10); no architect review recorded in the thread | S1–S20 (S1 split a/b; S6 and S18 unit runs first stayed green, unit tests strengthened in 15ee680) | 0077 |
| P6-07 Extensibility ADR (docs) | #91 → 0e37c7f (11-11 09:31Z) | f82bb22, 42862638521 | plan 11-10 17:06Z (Q1–Q4, conditions 1–6) | — (docs only) | 0083 |
| P6-07b Extension-point amendments (docs) | #92 → 15d7732 (11-11 11:12Z) | adefc2b, 43006281166 | owner-named docs task | — (docs only) | 0083 amendment |
| P6-06b Member lifecycle 🔒 | #94 → 33d084d (11-12 12:27Z) | d424972, 43211954735 (one earlier run cancelled) | plan 11-11 (Q1–Q8, C1–C9, A1–A6); no architect review recorded in the thread | S1–S27 (27/27, controls 27/27 green; S23 first survived, closed by a direct reader check in efc4eda) | 0084 |
| P6-06c Ownership transfer, bulk invite 🔒 | #95 → 838d18a (11-15 14:58Z) | f66a3bc, 43473227427 + 43480532423 | plan 11-12 13:49Z (Q1–Q7, conditions 1–5), test diff 11-13 (1–7); owner reviews 11-13 16:54Z and 17:19Z | S1–S30 at a896d5d (S7 first survived, closed by a test in 43c2037) + S31–S33; 17 re-run at f66a3bc, all caught | 0085 |
| maint: worker wiring fix | #97 → 31c7728 (11-16 15:57Z) | 86eea27, 43858488738 | owner card 11-16 10:52Z; architect approved 15:57Z | — | — |
| P6-06d E-mail domain verification 🔒 | #100 → f7c2a59 (11-30 13:50Z) | 417db64, 46387861472 (new-module rerun once: the i18n timing flake, §6) | plan 11-16 09:49Z (D1–D10, conditions 1–10); architect decisions 1–2 and test diff 11-18; architect code review CLEAN 11-30 09:49Z | S1–S19 (S16 was a gap, closed by a test in 551d6e5) | 0086 |
| P6-08 Two-cell isolation (tests) | #102 → 81a6b4b (11-30 17:49Z) | 7d348f2, 46468999538 | plan 11-30 14:57Z (D1–D4, conditions 1–10) | S1–S11 (S6 a/b) | — |

Every code task's Done-when suites were run red before the implementation commit (red logs under each task's folder); from P6-06 on, every 🔒 task kept a separate tests commit before the implementation (owner ruling on PR #84).

## 2. Done-when → tests, per task

File > "test name" at the task's final head (line numbers in the task's `proofs.md`). Where a whole `describe` carries an item, its name is given.

**P6-01 Global directory** (head 7d9a817; plan items 1–7, C1–C7)
1. Directory migrations only on `bricx_directory`, each migrator refuses the other's role: `packages/db/test/directory-migrate.int.test.ts` > "applies the real journal as directory_owner, once; history in directory_migrations", "refuses bricx_owner, on either database (wrong_role), before anything runs", "the cell migrator refuses directory_owner (wrong_role)", "sabotage: the cell journal run as directory_owner by the directory migrator is refused, not applied".
2. Resolve by slug and verified domain, bounded, one key else 422, same 404: `apps/api/test/modules/directory.test.ts` > "by slug: 200 with the cell route only, publicly cacheable for a day, no token needed", "unknown: 404 directory.not_found, max-age 60, the same body for a slug and a domain", "neither key, both keys, an unknown key, a malformed or an oversized value: 422, and the reader is never asked"; `directory.int.test.ts` > "by slug and by verified domain: 200 with the cell route".
3. Public, discoverable, no route without the variable: `directory.test.ts` > "without DIRECTORY_DATABASE_URL (a cell deployment) the route does not exist"; `auth-routes.test.ts` "the directory deployment"; `can-guard.test.ts` pinned list.
4. Cell immutable, no UPDATE/DELETE: `directory-migrate.int.test.ts` > "an organisation's cell and id never change, even as directory_owner (ADR 0020)", "the privilege matrix is exactly ADR 0071's".
5. Role isolation across databases: `tooling/db-bootstrap/test/db-roles.int.test.ts` > "bricx_directory exists and only the directory roles connect to it (P6-01, C1)".
6. `resolveCell()`: `packages/api-client/test/directory.test.ts` > "an e-mail address is sent as its lower-case domain only", "404 directory.not_found is CellNotFoundError: no default cell", "production refuses a cell route that is not https" (9 tests).
7. Launch regions: ADR 0071 D1; `pending.md` row struck (docs).
C2 reservation: `packages/db/test/directory.int.test.ts` > "reserved once, existing for the same (org_id, slug, cell)", "two organisations racing for one slug: exactly one reservation". C3: `directory-migrate.int.test.ts` > "a domain row needs verified_at (NOT NULL, C3)". C4: `directory.test.ts` > "its DI graph builds from the directory environment alone". C6: `packages/api-client/test/directory-gen.test.ts` > "after orval runs, src/directory.ts is byte for byte the same" and its control.

**P6-02 Organizations 🔒** (head 04bdd1a; DW1–DW4, C1–C4)
- DW1 create: `apps/api/test/modules/organizations.int.test.ts` > "a signed-in user with no org_id claim: 201, every row, the reservation, the attempt committed".
- DW2 reservation before the cell commits: "the directory down: 503, the attempt stays pending; the retry with the same key creates the organisation with that id", "the cell transaction fails after the reservation: nothing in the cell; the retry with the same key reuses the reservation (existing) …" (S1, S2).
- DW3 immutable data region, FKs: `packages/db/test/organizations.int.test.ts` > "id, slug, data_region and created_at never change, for the owner and the superuser too (P6002)", "roles.org_id and memberships.org_id reference organizations (P5-05 Also line): 23503 for a missing one".
- DW4 validation, cap, archive: "the next create past ORGS_MAX_CREATED_PER_USER is 409 request.conflict; an archived organisation still counts", "parallel creates with different keys never pass the cap", "archive: owner only (org.organization.archive); then 404 everywhere but GET /current".
- C1 contract kept: "no org_id claim and no X-Org-Id: 403 forbidden and no users row", "X-Org-Id without a membership there: 403 forbidden (membership_missing)". C2 replay: "committed: the same org with 201, nothing written twice". D14: "reserved: 409 organization.slug_unavailable, no attempt, no reservation". D15 dev cells: `packages/db/test/dev-cells.int.test.ts` > "inserts both launch cells once; a second run inserts nothing". D16 restore: "the restore runbook (D16): bricx_owner, in the organisation, clears archived_at; …".

**P6-03 Region configuration** (head 5ab75fe; items 1–7)
1. Every field, value and provenance: `packages/domain/test/region-config.test.ts` > "gives value and provenance for every field from every layer" (§3b); `apps/api/test/modules/region-config.int.test.ts` > "an organisation with no rows: its own columns (org) and the derived defaults (system)".
2. project > org > system, NULL inherits, 422 with no values: "%s: null and absent both inherit" (per field); API "project wins over org, which wins over system; null goes back to inherit", describe "validation (Done-when 2, owner condition C3)", "project row, %s: 422, nothing written".
3. RLS and permissions: `packages/db/test/region-configs.int.test.ts` > "RLS (Done-when 3): an organisation sees and writes only its own rows"; API "another organisation's rows are invisible: its project row reads as empty, its values never leak", "every role reads; only the owner (org.region_config.update) writes, project routes included".
4. Idle timeout: "the org's value shortens the session (401 session_expired after it); an org without one keeps the realm's 12 h", "a value above 12 h is refused (422) and the stored limit is unchanged".
5. Catalogue keys and generated files: `packages/permissions/test/roles.test.ts` "org.region_config: every role reads it…", `generate.test.ts` drift tests.
6. Org row refuses four columns, project rows the idle limit (DTO and CHECK): db "a project row refuses the idle timeout (D10); the org row takes it", unit "the org row refuses %s as an unknown field".
7. Empty PATCH 422, no-change 200 without audit: "an empty PATCH body is 422 on both layers, and nothing is written", "a change writes one audit event naming the fields, never the values; the same body again is 200 with no event and no write".

**P6-04 Adapter registry** (head eb0958c; items 1–4)
1. Boot refusals with a code and no value: `packages/adapters/test/registry.test.ts` describe "buildRegistry() refusals (D7)" (12 cases), "null_in_production: any Null adapter in production, at its index", "every code in ADAPTER_REGISTRY_ERROR_CODES is raised by a case above".
2. Null adapters: `packages/adapters/test/null.test.ts` describe "descriptor-only Null adapters (D12, C4)", "every pair, every instant: unavailable, never a number", "records and logs { templateKey, recipientHash } only, the hash 8 hex characters", "the key is per instance: …".
3. API and worker boot: `apps/api/test/adapters-boot.test.ts` > "the dev registry: the five Null adapters, frozen, for config.nodeEnv"; `apps/worker/test/adapters-boot.test.ts` > "a broken list refuses to start: adapter_registry, the code and the index, exit 1".
4. Adapter ids on region config: `region-config.int.test.ts` describe "the adapter registry (P6-04 Done when 4; …)", "registered ids are written: the Null adapters and the test adapters", "stored ids the registry does not know are returned as they are by both GET routes and /effective (D10)".

**P6-05 Projects & sites 🔒** (head 1d9f717; items 1–10)
1. CRUD, permissions, RLS: `packages/db/test/projects.int.test.ts` > "RLS (Done-when 1): another org's projects and sites are invisible; …"; `apps/api/test/modules/projects.int.test.ts` > "project.project.create is org scope only: a project manager cannot create (403)", "a project member of A gets the same 404 on B as on an unknown id; …".
2. Money and dates: "round-trips as a minor-unit string with its own currency; only update-key holders see it; others get null", "MoneySchema at the boundary: … are 422 and echo nothing".
3. Status machine: `packages/domain/test/project-status.test.ts` > "allows exactly the ruled moves among all 25 pairs"; API describe "the status machine (Done-when 3, C3)".
4. Geometry: `packages/validation/test/geo-polygon.test.ts` > "CW and CCW input of the same polygon parse identically (C6)"; db "the area bound is 1 000 km²: …", "a GiST index on geom, and a point-in-site query uses it (EXPLAIN)"; API "a self-intersecting boundary is 422 invalid_polygon; one over 1 000 km² is 422 polygon_too_large; never a 500, nothing written".
5. FKs and site keys: `apps/api/test/p6-05-sites-access.int.test.ts` > "siteIds on POST: sorted, carried in the response; the site keys hold on exactly those sites"; `grants-source.test.ts` > "a membership's site keys on its open assigned sites; on an archived one read keys only".
6. Code unique per org, case-insensitive: db "the code is unique per org regardless of case (C7); another org may reuse it"; API "… 409; another org may reuse it (Done-when 6, C7)".
7. Orphans fail loudly: `packages/db/test/projects-migrate.int.test.ts` describe "migration 0011 fails loudly on existing rows it would refuse (D11, C1, C9)".
8. No cross-org reference: "a site, a project membership and a region row cannot point at another org's project", "an elevation's project is the org's; its site belongs to that project".
9. Region-config project PATCH 404/409: "another organisation's project is 404 on every project route, like an unknown one; …", "an archived project's row reads (200) but its PATCH is 409, nothing written (P6-05 C2)".
10. P6-04 adapter checks on real project rows: the region-config project PATCH cases above.

**P6-05b Seed & fixtures** (head 566a347; Verify: `pnpm db:seed` twice is idempotent; decisions C1–L1, conditions 1–6)
- Idempotent: `packages/db/test/seed.int.test.ts` > "the second run writes nothing and finds no drift (H1)", "the CLI seeds as bricx_app and prints the same counts-only summary each run (I1, condition 5)". Live run in §3c.
- C1 "a handle that is not bricx_app is refused before any write (C1)"; D `seed-dataset.test.ts` > "never opens a pool or a raw client: withTx() is the only way in"; E1 `packages/config/test/seed.test.ts` > "refuses production, whatever the URL" + `seed-config-oracle.test.ts` "seed config agrees with pg's parser"; F "every id in the dataset is a committed UUIDv7 literal at the seed instant"; G "every created_at and updated_at is the seed instant (condition 2)"; H1 "a row the targetless ON CONFLICT skips … is drift, and nothing is written"; J1 "the rows carry the dataset's regions, currencies and boundaries (J1)"; K1 "each organisation has the twelve roles with the default bundles"; RLS "one organisation never sees the other's rows (FORCE RLS)".

**P6-05c, P6-05f, P6-07, P6-07b (docs only).** Done when: no code, migration or dependency change and `pnpm verify` green, checked on each PR (diffstat under `docs/` only; CI 6/6). P6-05c: every finding S1–S13 maps to a task or an owner action (ADR 0079 table; S13 is the owner action, §6). P6-05f: every capability maps to a task ID, none renumbered or ticked (ADR 0082). P6-07: ADR 0083 topics each carry decision, rejected alternatives, data shape, permission keys and test strategy (`p6-07/proofs.md` §2 line table); accepted by the owner 2026-11-10 before P8-01.

**P6-05d Rate limiting 🔒** (head fc0929f)
- Burst → 429 + Retry-After: `apps/api/test/rate-limit.test.ts` > "a user over the user limit gets 429 with Retry-After; another user of the org does not"; `rate-limit.int.test.ts` > "counts per key, blocks over the limit, and gives the key the window as its expiry".
- Window reset: int "after the window the caller is allowed again".
- Org A does not throttle org B: "an org over the org limit gets 429; another org does not (S1)".
- Spoofed X-Forwarded-For: describe "TRUST_PROXY (S2)".
- Valkey down per class: describe "store down (C2, S4)"; int "default routes fall back, auth_adjacent fails closed (503, Retry-After 5), one warn line each; …".
- No token, sid or e-mail in logs: "no token, sid, sub, forwarded header or key in any log line, …".
- C3/C4 "C3: every rl:v1:* key the app writes has PTTL > 0 and the approved shape, no address"; C5 "revocation keeps its 500 ms bound and fails closed with limiter commands in flight; …"; order "bad tokens from one address: 401 until the ip limit, then 429".

**P6-05e Keycloak hardening 🔒** (head deb69f8)
- Weak password refused (live): `tooling/keycloak-realm/test/realm-hardening.int.test.ts` > "T1 too short: 11 characters is refused, 12 is accepted", "T4 a denylisted password of 12+ characters is refused, in any letter case", "T5 a password reused from the last 5 is refused; the 6th back is allowed", "a too-short and a denylisted new password are refused; a strong one signs in".
- Admin event recorded: "T7 creating a user with a password, resetting it and regenerating a client secret are admin events; no secret and no representation is in any event", "T10 the realm keeps admin events 365 days, with details off".
- Owner without OTP at `acr` `pwd` gets 401 step-up: `apps/api/test/p6-05e-owner-step-up.int.test.ts` > "owner-level actions are 401 step-up with the RFC 9470 challenge; a read is allowed; their OWN session and device revoke at pwd (204)"; "with bricx-mfa mapped: OTP at login, acr mfa, the owner-level actions succeed".
- Realm import still idempotent: `realm-import.int.test.ts` > "every value the file sets is the value Keycloak holds"; reconcile "T8 a fresh import of the file is already in sync", "T9 a realm with the OLD settings: --check exits 1 naming the fields; apply brings it to the file; …".
- Runbook states the change path: `docs/runbooks/keycloak.md` (reconcile, lost OTP :80).

**P6-06 Secure invitations 🔒** (head 15ee680; the 15 items of ADR 0077 "Done-when: the 15 items and their red-first tests")
2 token: `packages/db/test/invitations.test.ts`; `invitations.int.test.ts` > "a verified matching e-mail joins once… (S1)", "expiry at the Clock (S2…)". 3 statuses and sweep: worker `invitations.int.test.ts` "the sweep". 4 resend: "resend rotates (S8…)". 5 one pending: `migration-0013.int.test.ts` "two concurrent inserts…". 6 verified address, uniform error, concurrency: "the uniform 404 (S14)", "20 concurrent accepts… (S11)", `invitations-accept.int.test.ts` (live userinfo). 7 no token anywhere: leak scan in `invitations.int.test.ts`, worker log scan, worker `invitations.test.ts` "mints in ONE transaction…". 8 cell hint, activate public and fail-closed: `rate-limit.int.test.ts` "POST /v1/invitations/activate… is 503". 9 edge cases: "the inviter removed (S10)", "the inviter demoted (S17)", one test each. 10 no escalation, no self role change: "escalation (S4…)"; `memberships.int.test.ts` C5 tests. 11 finance keys only from a holder; step-up: "escalation (S4…)" at acr `pwd`. 12 migration 0013: `migration-0013.int.test.ts`, `rls.int.test.ts`, `roles.test.ts` "the bundle is exactly VIEWER_KEYS…". 13 audit, deduplicated denials: `invitations.test.ts` (recorder). 14 outbox retry: worker "a failing adapter is retried…". 15 i18n and seed counts (13 roles): `pnpm i18n:check`; seed suites. Item 1 is the ADR's Context (audit findings).

**P6-06b Member lifecycle 🔒** (head 08b6599 → d424972 CI fix; 19 items, ADR 0084)
1 suspend: `apps/api/test/modules/members-lifecycle.int.test.ts` > "a suspended member loses access on the next request (403 membership_missing) and their sessions in the org end in the same transaction; …", "no log line carries a suspension or renewal reason". 2 reactivate: "reactivation: the role and project rows count again on a NEW sign-in; the sessions ended by the suspension stay ended …". 3 invitations revoked: same + "a suspended member gets no new elevation (409); …". 4 `sod_no_approver`: `p5-07-done-when.int.test.ts` > "P6-06b (ADR 0084, C1): a suspended or expired member is no approver; …". 5 last owner, self: "the last ACTIVE owner cannot be suspended (409) …", "nobody suspends, reactivates or renews themselves: 403, …". 6 project suspend, raw RLS: "a project-level suspension takes that project's keys and id away on the next request, …"; `migration-0014.int.test.ts` describe "sites_assigned_select v2, at raw RLS level (C1, S10)". 7 readers registry: `membership-readers.test.ts` describe "the readers of an open membership (C1)". 8 stream sources: `stream-sources.int.test.ts` > "the two sources are the views the generated sync-streams.yaml names" (+5). 9 lazy expiry: "the end is exact at the Clock, with no job involved: …", "a temporary ORG membership ends the same way: …". 10 expiry job: worker `memberships.int.test.ts` > "a 3 s temporary org membership: published at once as a delayed job; …", "a renewed membership's old job completes as renewed and records nothing; …". 11 renewal: "a project membership is renewed by project.member.assign with a reason; …". 12 notice and list: "a temporary project membership: the delayed memberships.expire job is an outbox row of the assign …", "GET /v1/members?expiringWithinDays=N lists …". 13–15 external subset: `packages/permissions/test/external.test.ts` describe "EXTERNAL_ORG_KEYS: the allowlist (C3)"; `grants-source.test.ts` describe "buildAccess(): external members (P6-06b, ADR 0084, C3)". 16 external reach: `external.int.test.ts` > "an external invitation needs a project (422 at projectId) and is never for the owner role (409); …". 17 activity: `member-activity.int.test.ts` > "an auditor reads what the member did and what was done to their memberships in this org, …". 18 migration 0014: describe "expand only: rows written before 0014" (+7). 19 i18n, seed: `pnpm i18n:check`, seed suites. EXPLAIN of the `accessRowsFor` hot path on seeded data: `p6-06b/explain/` (PR #94 body).

**P6-06c Ownership transfer and bulk invitations 🔒** (head f66a3bc; ADR 0085 items 1–19)
1 `auth_time` live: `tooling/keycloak-realm/test/realm-login.int.test.ts` > "bricx-mfa user: prompt=login&acr_values=mfa&max_age=300 asks password and OTP again and moves auth_time forward; a refresh keeps the new auth_time". 2 fails closed, 300/301 s: `apps/api/test/fresh-auth.test.ts` > "now, 300 s ago and 5 s ahead pass; 301 s ago, 6 s ahead, missing or acr pwd are 401 auth.reauth_required with the challenge", "iat never stands in for auth_time: …". 3 owner by `system_key`: `ownership-transfers.int.test.ts` > "owner by system_key only (DW3, S1): a custom role holding every key is 403 …". 4–7 start rules, one pending, lock, SoD: "the recipient and the previous role (DW4): …", "one pending transfer (DW5): 10 concurrent starts give exactly one 201, …", "accept waits for the org lock (S7): …", "SoD (DW7, Q1, S10): the initiator accepting is 403 …". 8 expiry: "the expiry boundary at the Clock (DW8, S14): …"; worker `ownership.int.test.ts` > "a due transfer expires once: one event as system with the outbox id, …". 9–11 cascades, MFA v4, audit: "suspending the recipient, removing the recipient, re-roling the recipient, suspending the initiator, archiving the org: each cancels the pending transfer with its cause". 12 access at accept: "the recipient accepts: roles swap, both audited, mfa checks for both; the outgoing owner's same token is refused an owner action on the next request (K1)". 13 owner guard: "PATCH to or from owner is 409 ownership.transfer_required from the API's own check: …", `migration-0015.int.test.ts`. 14 bulk submit: `invitation-batches.int.test.ts` > "202: every row checked like a single invite; …", "the quota (K4, S28): …", "replay (K4, S30): …". 15 bulk worker: worker `invitation-batches.int.test.ts` > "each pending row becomes an invitation by the single invite's statement; …", "idempotent (S20): …". 16 purge: "no worker: a read one hour after creation settles every pending row not_processed …"; worker "a batch still queued an hour after creation: …". 17 inviter changed: "demoted (still active, lost org.member.invite): the invitation is created and its e-mail IS sent …; the API's accept refuses it (K5)". 18 migration 0015: `migration-0015.int.test.ts`, `rls.test.ts`, `grants.int.test.ts`. 19 `pnpm i18n:check`.

**P6-06d E-mail domain verification 🔒** (head 417db64; DW1–DW15, full map in `p6-06d/approval-pack.md` (b))
DW1 `packages/db/test/domains.test.ts` > "lower case, one trailing dot stripped, punycode for an IDN"; `apps/api/test/modules/directory.int.test.ts` > "Unicode resolves as its punycode; an invalid IDN is 422". DW2 `apps/api/test/modules/domains.int.test.ts` > "201: pending, normalised, the TXT record …", "an administrator write at acr pwd is 401 permission.step_up_required". DW3 `apps/worker/test/domains.int.test.ts` > "the value on both: verified …", "on one resolver only (S3), another org's token or a different case …"; db "bounds: only the first 50 records and 4 KB are read". DW4 `packages/db/test/directory-domains.int.test.ts` > "every read or write of a directory table is refused (S2)", "claimed, then already_yours …, never an org id (S7)", "release: only the holder's row goes (S8)". DW5 worker > "B's pending claim never blocks A; A verifies; B is failed/held_elsewhere, never told A's id; resolve answers A's cell" (and P6-08 E3). DW6 "3 definitive failures within 14 days do not release; spanning 14 days they do; …", "a transient answer never counts (S9) …". DW7 `migration-0016.int.test.ts` > "expiry at the DATABASE clock: refused one ms early, allowed at expires_at exactly …"; worker "the advisory-lock wait crosses expires_at …". DW8 `apps/worker/test/domains.test.ts` > "fewer than two resolvers refuse to build; a domain that is not normalised never reaches a resolver (S5)", "the queue's Worker: one job at a time, at most one a second, …"; api unit "the 60 s cooldown is 429 (S12)". DW9 "audit rows, outbox payloads and log lines never carry a token". DW10 `rls.int.test.ts` > "the database holds exactly the registered tenant tables …"; m0016 "another org's claim is invisible …". DW11 `mfa.test.ts` > "MFA_ADMIN_PERMISSIONS is exactly the reviewed list …"; `catalogue.test.ts` > "31 resources, exactly the approved list". DW12 m0016 "the table: FORCE RLS …"; `seed.int.test.ts` > "the second run writes nothing and finds no drift (H1)". DW13 "a manual absent check moves no schedule and counts nothing". DW14 "a crash between the directory and the cell leaves the claim pending; the retry verifies it", `directory-domains.int` "nesting (DW14)". DW15 m0016 "23505 within the org; another org may hold the same domain pending …".

**P6-08 Two-cell isolation** (head 7d348f2): see §3a; the Done-when text (ROADMAP.md:562) maps to "each API is its own cell: …", the route sweep, E1–E4 and the leak scan.

## 3. Exit criteria

### 3a. Two orgs in two cells fully isolated (P6-08)

`apps/api/test/p6-08-two-cell.int.test.ts` (17 tests) with `apps/api/test/support/two-apis.ts`: two cell databases (af-south-1, eu-west-1), two API instances (`createApp` each, with its own `CELL_ID`, cell database, Valkey and issuer) and one directory, organisations built through the real routes. Run alone, verbose, on main 81a6b4b (`logs/p608-verbose.log`, exit=0, 82 s):

```
✓ two APIs, two cells, one directory > each API is its own cell: its organisation exists only in its own database
✓ tables (derived from pg_catalog) > each cell's tables are exactly the tenant, system-tenant, cell-level and infrastructure lists
✓ tables (derived from pg_catalog) > every tenant table holds a row of each cell's organisation; every cell-level table a row
✓ route sweep (derived from the OpenAPI document) > the public operations are exactly the pinned list; every other operation declares security
✓ route sweep > every guarded operation refuses a token of the other cell's issuer: 401
✓ route sweep > API a with cell b's ids in every path parameter and id-like query and body field: 404 or 422 at that field; nothing written   19703ms
✓ route sweep > API b with cell a's ids in every path parameter and id-like query and body field: 404 or 422 at that field; nothing written   19827ms
✓ E1: slug routing > each slug resolves to its own cell through either API
✓ E1: slug routing > API B registering A's slug is refused by the directory; A's resolve is unchanged; cell B has no such org
✓ E2: an invitation token is refused by the other cell > activate and accept of each cell's token on the other cell: 202 and 404, nothing written, an other_cell log line
✓ E2 > control: each token is accepted by its own cell
✓ E3: the domain contest through the real routes > both claims are pending; A verifies first, B's check then ends held_elsewhere; B's read names no org of A; resolve answers cell A through either API
✓ leak scan (to_jsonb of every row of every table) > the values both cells hold are exactly the shared-on-purpose ones and E1's slug
✓ leak scan > no row in cell a holds a value only cell b has
✓ leak scan > no row in cell b holds a value only cell a has
✓ leak scan > the directory is a registry: its tables and columns are exactly the pinned ones; of each cell it holds only the org id, slug and verified domain
✓ E4: API A never connects to cell B > with API B closed, cell B's Postgres has no session of any API role; with cell B's Postgres stopped, API A's sweep answers the same   20207ms
 Test Files  1 passed (1)
      Tests  17 passed (17)
```

**No leak was found.** The values both cells hold on purpose are the contest domain, the audit genesis hash and the contest claim's request hash (and E1's refused slug, which cell B only records as a refused attempt). Sabotages S1–S11 (`/mnt/project-files/p6/p6-08/sabotage/summary.txt`), each red and restored: S1 API B pointed at cell A's database; S2 API A holds a second pool to cell B; S3 the invitation token's cell check removed; S4 resolve answers a fixed cell; S5 the directory allows a duplicate slug; S6a an operation made public outside the pinned list; S6b an unclassified id-like body field; S7 a tenant table with no fixture row; S8 one of cell B's ids planted in a cell A row; S9 `held_elsewhere` answered as claimed; S10 a refused id still writes (an empty revoke audited); S11 a scaffolded module not recognised (with its green control). The same suite ran inside the full api integration run (§4) and in CI on PR #102 and on main.

### 3b. Effective-config resolver tested for every overridable field, from every layer

The field list is `REGION_CONFIG_FIELDS` (`packages/domain/src/region-config.ts:22`): the ROADMAP's overridable fields `currency`, `reportingCurrency`, `language`, `timezone`, `formatLocale`, `units`, `taxProfileId`, `paymentAdapters`, `accountingAdapter`, `rateLibrary`, plus the org-only `sessionIdleSeconds` (P5 ruling D6) and `invitationTtlHours` (P6-06): 12 fields. The tests are generated from that list, so a new field is covered or the suite fails.

- **Every overridable field, every layer:** `packages/domain/test/region-config.test.ts:207` "gives value and provenance for every field from every layer" runs `checkEveryField()` (`:109`): for each field it resolves with no rows (system, or org for the organisation's own columns), with an org row (org) and with an org row plus a project row and the project's columns (project, or org for the org-only fields), checks value **and** source, and checks the answer's keys equal the field list. Per field: `:212` "%s: project wins over org, which wins over system", `:246` "%s: null and absent both inherit".
- **The suite can fail:** `:361` describe "sabotage: a resolver that drops one field fails the generated suite": "dropping <field> is caught" for all 12 fields, and `:379` "ignoring the project layer is caught".
- **End to end through the API:** `apps/api/test/modules/region-config.int.test.ts` "an organisation with no rows: its own columns (org) and the derived defaults (system)", `:325` "project wins over org, which wins over system; null goes back to inherit", the 14 org-row and 6 project-row validation cases, and the adapter, permission, idle-timeout and step-up tests.

Output on main 81a6b4b: `logs/region-config-unit.log` (`packages/domain`, 67 passed, exit=0; the run lists all 12 "dropping … is caught" cases and 19 per-field layer cases), `logs/region-config-int.log` (36 passed, exit=0).

### 3c. `pnpm db:seed` twice after `pnpm dev:reset`: equal row counts

From `logs/clean-clone.log` (:426–:716), in the fresh clone: `pnpm dev:reset` (reset exit=0: the stack and its volumes deleted), `pnpm dev:up && pnpm db:migrate` (migrate exit=0), then `pnpm db:seed` twice, with a per-table `count(*)` of both databases after each run (`counts-1.txt`, `counts-2.txt`, read as the bootstrap superuser inside the container):

```
$ pnpm db:seed   (first)
seed: organizations 2, users 26, region_configs 4, roles 26, role_permissions 618, memberships 26, projects 2, sites 4, project_memberships 18, project_membership_sites 4; no drift
seed1 exit=0
$ pnpm db:seed   (second)
seed: organizations 2, users 26, region_configs 4, roles 26, role_permissions 618, memberships 26, projects 2, sites 4, project_memberships 18, project_membership_sites 4; no drift
seed2 exit=0
$ diff counts-1.txt counts-2.txt
diff exit=0
bricx_dev bricx.role_permissions 618
```

Both runs print the same counts-only summary, the second finds no drift, and the row counts of every table in `bricx_dev` and `bricx_directory` are identical (`role_permissions` 618, as expected; `bricx_migrations.applied` 17, directory migrations 2, `directory.cells` 2, `directory.blocked_domains` 153). The committed test of the same thing is `packages/db/test/seed.int.test.ts` "the second run writes nothing and finds no drift (H1)".

### 3d. Clean clone → install → dev:up → db:migrate → db:seed → `/health/ready` 200

`logs/clean-clone.log`, run at 2026-11-30T18:30:33Z: the container's earlier `bricx-dev` containers and volumes removed first ("volumes left: 0"), then a fresh `git clone` of the repository (HEAD 81a6b4b, no `.env`, no `node_modules`):

```
$ node -v; pnpm -v; docker version --format '{{.Server.Version}}'
v24.22.2
12.18.0        (the global pnpm; the repo's packageManager runs 10.34.6: "Done in 2.6s using pnpm v10.34.6")
29.9.2
$ pnpm i && pnpm dev:up && pnpm db:migrate && pnpm db:seed
…
seed: organizations 2, users 26, region_configs 4, roles 26, role_permissions 618, memberships 26, projects 2, sites 4, project_memberships 18, project_membership_sites 4; no drift
exit=0  (105 s)
$ pnpm dev:api &
$ curl -sS -i http://127.0.0.1:4000/health/ready
HTTP/1.1 200 OK
{"status":"ok","info":{"db":{"status":"up"},"valkey":{"status":"up"},"s3":{"status":"up"}},"error":{},"details":{"db":{"status":"up"},"valkey":{"status":"up"},"s3":{"status":"up"}}}
health/ready http_code=200
health exit=0
```

`/health/live` answered 200 too. Every compose service was healthy (`docker compose ps` at the end: postgres, s3, valkey, keycloak, clamav, otel-lgtm, powersync, mailpit). Caveat: the Docker image cache and the pnpm store of this container were warm, so 105 s is not a cold-start time; P2-01's 3-minute cold-start budget is measured on the owner's machine, not here.

## 4. Checks on main 81a6b4b

**CI on main 81a6b4b:** run 859 (46477579833, push, 2026-11-30 17:49Z) **success**, all six jobs (`logs/github/checks-main-81a6b4b.json`): install 0.3 min, pr-title 0.3, security 0.9, verify 3.5, integration 16.8, new-module 17.2.

**Battery on a clean checkout of main 81a6b4b** (`logs/summary.txt`; every header `# tree 0 changed tracked paths`; the five integration suites one at a time, verbose; `pnpm verify --force` with no turbo cache):

| Check | Log | Result |
|---|---|---|
| `node -v`, `pnpm -v`, `docker version` | `env.log` | v24.22.2, 10.34.6, 29.9.2 |
| `pnpm install --frozen-lockfile --offline` | `install-frozen.log` | exit=0 |
| `pnpm audit:prod` | `audit-prod.log` | no known vulnerabilities (fastify and handlebars overrides per ADR 0051, 0038), exit=0 |
| `pnpm verify --force` | `verify-force.log` | 62/62 tasks, exit=0 (unit tests: api 851, permissions 550, db 545, domain 489, validation 451, i18n 447, worker 292, config 380, ids 328, money 271, api-client 180, xstate-mirror 132, keycloak-realm 72, adapters 53) |
| `@bricx/db` integration | `int-db.log` | 26 files, 711 passed, exit=0 (215 s) |
| `@bricx/api` integration | `int-api.log` | 40 files, 587 passed, exit=0 (726 s) |
| `@bricx/worker` integration | `int-worker.log` | 11 files, 91 passed, exit=0 (208 s) |
| `@bricx/db-bootstrap` integration | `int-db-bootstrap.log` | 3 files, 30 passed, exit=0 |
| `@bricx/keycloak-realm` integration | `int-keycloak-realm.log` | 3 files, 39 passed, exit=0 |
| `pnpm i18n:check --force` | `i18n-check-force.log` | 3 locales × 6 namespaces, 183 keys, 35 glossary terms, exit=0 |
| `node scripts/semgrep.mjs --selftest` | `semgrep-selftest.log` | every rule caught exactly its known-bad lines, exit=0 |
| `node scripts/semgrep.mjs --scan` | `semgrep-scan.log` | 17 rules on 886 files, 0 findings, exit=0 |
| `node scripts/gitleaks-staged.mjs --history` | `gitleaks-history.log` | 75 commits scanned, no leaks found, exit=0 |
| `pnpm check:workspace` | `workspace.log` | exit=0 |
| `pnpm gen:api && git diff --exit-code -- packages/api-client` | `gen-api.log` | no diff, exit=0 |
| `git status --short` after everything | `git-status.log` | 0 entries, exit=0 |

Every P6 task PR also had all six checks green on its final head (§1).

## 5. Security gate (ROADMAP rule 5, ADR 0079)

ROADMAP rule 5 (ROADMAP.md:35, from P6-05c): each phase exit lists the `docs/security/asvs-l2.md` rows and the `docs/security/threat-model.md` entries the phase touched, each with test evidence. P6 is the first phase exit under this rule; the owner's list for this report did not name it, so it is added here.

**Threat-model entries P6 touched** (`docs/security/threat-model.md`, "Existing modules"):

| Entry | P6 control | Test evidence |
|---|---|---|
| Token validation (S): throttling (S1) | P6-05d per-IP, per-user, per-org buckets | `rate-limit.test.ts` "an org over the org limit gets 429; another org does not (S1)", "bad tokens from one address: 401 until the ip limit, then 429" |
| Sign-in (S, D): weak passwords, owner/admin MFA (S2) | P6-05e policy, denylist, `MFA_ADMIN_PERMISSIONS` | `realm-hardening.int.test.ts` T1–T7; `p6-05e-owner-step-up.int.test.ts` T11–T14 |
| Authorization guard (E): per-key MFA beyond `finance.*` | pulled forward into P6-05e | `packages/permissions/test/mfa.test.ts` (completeness); T11, T14 |
| Tenancy (I, E): cross-tenant read or write | P6-08 two cells, two APIs | `p6-08-two-cell.int.test.ts` route sweep, leak scan, E4 (§3a) |
| Organisations and directory (I, E) | ADR 0071, 0072 | `directory-migrate.int.test.ts` "the privilege matrix is exactly ADR 0071's"; `organizations.int.test.ts` archive and C1 tests; P6-08 E1 |
| Region config and adapters (T, E) | ADR 0073, 0074 | `registry.test.ts` "null_in_production …"; `region-config.int.test.ts` RLS and permission tests |
| Projects and sites (I, T) | ADR 0075 | `projects.int.test.ts` contract value and RLS tests |
| Member lifecycle (E, S, I) | ADR 0084 | `members-lifecycle.int.test.ts`, `stream-sources.int.test.ts`, `membership-readers.test.ts` |
| Ownership transfer and bulk invitations (E, S, R, I) | ADR 0085 | `ownership-transfers.int.test.ts`, `fresh-auth.test.ts`, `invitation-batches.int.test.ts` |
| E-mail domain verification (S, T, I, D, E) | ADR 0086 | `directory-domains.int.test.ts`, worker `domains.int.test.ts`, P6-08 E3 |
| Public edge (D, I): rate limiting (S1) | P6-05d | `rate-limit.int.test.ts` (live Valkey) |

**ASVS chapters P6 touched** (`docs/security/asvs-l2.md`): V1 (ADRs 0071–0086, the threat model), V2 Authentication (P6-05e: password policy, admin MFA, step-up), V3 Session management (P6-03 org idle limit: `region-config.int.test.ts` "the org's value shortens the session …"; P6-06b suspension ends sessions), V4 Access control (RLS on every new tenant table, `rls.int.test.ts`; P6-08), V11 Business logic (project status machine, idempotent creates, SoD with suspended approvers), V13 API (P6-05d rate limits, 429 problem+json).

**Gap, not fixed:** `asvs-l2.md` is still at chapter level with the statuses ADR 0079 gave it on 2026-11-09 (every touched chapter "Partial"), and no per-requirement row was added when P6-05d or P6-05e closed, although its header says rows are added "as each owning task closes". The threat model's P6 rows exist but carry no test links. Updating both is a docs chore for the owner to schedule (or to fold into the exit-close PR if the owner says so).

## 6. Open items

Nothing below was started or fixed by this report.

### 6a. Carried from P5

- **P5-02b Keycloak dev-stack import volume** (ROADMAP.md:397, unticked). P5 exited with it open (owner ruling 2026-11-06: carried as a chore, never ticked here). Unchanged in P6.

### 6b. Chores (the full queue)

| # | Chore | Where it was found | State |
|---|---|---|---|
| 1 | `@bricx/i18n` `test/limits.test.ts` > "prescanMessage > is linear" fails under load (wall-clock ratio, 285 vs 219 ms on CI) | P5-03 sabotage run; CI new-module on PR #100 (rerun green) | PR #100 comment; PROGRESS P6-08 row |
| 2 | Blocklisted-domain pending claims: a claim for a domain the directory blocks answers P6002 on every check until its 7-day expiry, instead of failing at once | P6-06d / P6-08 | PROGRESS P6-08 row |
| 3 | The domain-verification runbook does not name the resolver operators the production config must use | P6-08 | PROGRESS P6-08 row |
| 4 | `s3-bucket.int` Docker flake (the S3 container start, seen in local integration runs) | P6-08 | PROGRESS P6-08 row |
| 5 | The single invite's idempotency store keeps the invitee's e-mail address in `idempotency_keys` for 24 h | P6-06c | ADR 0077:195 (residual) |
| 6 | `packages/db/test/database.int.test.ts` "ping succeeds as bricx_app" leaves one connection after close, seen once in P4 and once in a P5-05 sabotage run | P4 | P5 exit report §7 |
| 7 | `packages/db` unit coverage is low (75.30% lines, 74.39% statements lines in this battery; 70.82% at P6-03) | P6-03 architect ruling | ADR 0073 Also |
| 8 | Fold the org idle-limit read into the session tracker's transaction | P6-03 architect ruling | ADR 0073 Also |
| 9 | Suspected P6-05 site-list flaw (a 500 on a site list, never confirmed). **The P6-08 route sweep found no leak and no 5xx** on any site route with the other cell's ids, and every own site read answered 200 (`logs/p608-verbose.log`) | P6-06b | proposed, unconfirmed |
| 10 | `apps/api/src/common/auth/can.guard.ts:20` comment still says "a finance key (requiresMfa, MFA_KEY_PREFIX)"; since P6-05e `requiresMfa` is finance **or** admin keys. Comment only, the guard was left byte-identical as ruled | P6-05e | disclosed in PR #88 |
| 11 | ADR 0079 owner action S13: GitHub settings (secret scanning, push protection, private vulnerability reporting, 2FA enforcement, signed commits) checked and recorded in `docs/runbooks/github-settings.md`. With it, the P1 owner items: delete branch `p1-06-throwaway-lint-red`, apply that runbook, spot-check the ADR 0031–0033 negatives | P6-05c | owner |
| 12 | P13-01 role-bundle sync for existing organisations | P6-03 architect ruling | ADR 0073 Also, ROADMAP P13-01 |

**New in this report (from P6-08):**

| # | Finding | Evidence |
|---|---|---|
| N1 | Three routes answer an id they do not know with an **empty 200** instead of 404: `GET /v1/projects/{projectId}/members`, `GET /v1/users/{userId}/sessions`, `POST /v1/users/{userId}/sessions/revoke`. No other cell's data is returned and nothing is written (P6-08 pins them as special cases with a fresh-id control), but the answer does not tell "unknown" from "empty" | `apps/api/test/p6-08-two-cell.int.test.ts:992` (SPECIAL), `logs/p608-verbose.log` |
| N2 | The CI `integration` job grew from about 10.5 min (PR #100, run 46387861472: 10.4 min; new-module 17.8 min) to about 17 min (PR #102, run 46468999538: 16.8 min); at the P5 exit it was 7.2 min (run 42210132486). The P6-08 suite alone took 172 s locally; peak RSS in the full local run 3572 MiB (node) and 3307 MiB (containers) | `logs/github/jobs-*.json`; main 81a6b4b run 46477579833: integration 16.8 min, new-module 17.2 min |

### 6c. Dependabot pull requests open on 2026-11-30

Nobody pushes to a Dependabot branch; none was merged in P6. #101 npm minor-and-patch group, 30 updates (2026-11-30; replaces the closed #96, #98, #99); #93 github-actions group, 2 updates (2026-11-12); #70 `@nestjs/swagger` 11.4.7 → 12.1.1, #69 `@nestjs/common` → 12.4.0, #68 `@nestjs/core` → 12.4.0, #64 `@nestjs/platform-fastify` → 12.3.2, #66 `@nestjs/terminus` → 12.1.0 (one NestJS-major decision; ADR 0051 pins Nest 11 and nestjs-zod declares `^10 || ^11`); #67 `@types/node` 25.9.9 (ADR 0024 pairs it with Node 24); #65 typescript 6.0.3 (ADR 0026 stays on 5.9). Raw list: `logs/github/open-prs.json`.

### 6d. "(for architect review)" markers from P6 still open on main 81a6b4b

`git grep -n "for architect review"` with `git blame` per line (`logs/architect-review-markers.log`): 193 open markers, **10 from P6 commits** (the rest predate P6). Grouped by decision:

| Task | Marker | Where |
|---|---|---|
| P6-01 | The directory's 200 answers are cached a day (`max-age 86400`) "because a cell route never changes" | `apps/api/src/modules/directory/directory.controller.ts:23` (the open question on ADR 0071 D5) |
| P6-06 | `@bricx/i18n` imports its JSON with `with { type: "json" }` so the worker loads it under Node ESM; Metro and Hermes are checked at P7 | `packages/i18n/src/catalog.ts:9`, `docs/adr/0077-secure-invitations.md:126`, `docs/PROGRESS.md:72` |
| P6-06b | An external member keeps only `EXTERNAL_ORG_KEYS` (today `org.region_config.read`) of the org role | `packages/permissions/src/external.ts:29`, `docs/adr/0084-member-lifecycle.md:59` |
| P6-06b | `supply.material` is denied to external members as "the organisation's material catalogue" | `packages/permissions/src/external.ts:65` |
| P6-06c | Ten disclosures (409 at expiry and who records it; outbox payloads carry a user id; nullable `role_id`; owner-role check order; idempotency answer shape; `ownership.sweep` line; fail-closed guard v2; `@Optional()` canceller; two open readers; changed test files) | `docs/adr/0085-ownership-transfer-bulk-invite.md:88` |
| P6-06c | The bulk worker does not expire a stale pending invitation first, so that row reports `pending_exists` | `docs/adr/0085-ownership-transfer-bulk-invite.md:144` |
| P6-06d | Seven disclosures (unit-level answer bound; DW5 without a second API, now covered by P6-08; normaliser in `packages/db`; `FOR UPDATE` held during the directory claim, about 22 s at most; worker pool peak 8 of 10; three outbox topics with no consumer; `dev:reset` for the new role) | `docs/adr/0086-email-domain-verification.md:102` |

PR #95 (P6-06c) had two owner review rounds and PR #100 (P6-06d) a clean architect code review, but neither review converted these headings, so they are listed as still open. The other P6 markers were stamped "architect-reviewed <date>" by the docs commits on PRs #81–#84.

### 6e. Launch blockers (production sends or routes nothing until these land)

| Blocker | Recorded in | Closing task |
|---|---|---|
| No production e-mail adapter: invitations send nothing until the SES adapter (production refuses the dev `mailpit` adapter; the outbox retries, never drops) | ADR 0077:62 (G3), ROADMAP.md:770 | P12 (SES) |
| Keycloak SMTP is unset in the realm file (activation and execute-actions e-mail) | ADR 0077:62 | P13-01 (deployment config) |
| Directory-only entry point: a global directory instance today needs the full API configuration | ADR 0071 C4, ROADMAP.md:802 | P13-01 |
| The worker's own directory credential (`directory_domain_writer`, EXECUTE on `claim_domain()`/`release_domain()` only) and its two production settings | ADR 0086:50, :141; ROADMAP.md:811 | P13-01 |

## Owner decision

_Left for the owner: P6 exit approved or not; whether P6 may exit with the open items in §6 (P5-02b, the chores, the two new findings, the "(for architect review)" markers, the launch blockers); the 🔒 tasks with no architect review recorded in the thread (P6-05d, P6-05e, P6-06, P6-06b); Dependabot decisions._
