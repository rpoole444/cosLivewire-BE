# Production community release checklist (Heroku)

This is an **operator checklist, not an executable deployment script**. This PR is a draft until the production app and its database have been verified. The frontend community update is already live in compatibility mode. Do not merge merely because a GitHub or Vercel check is green: the production API is on Heroku.

## 1. Confirm the target and baseline

- Sign in securely to the Heroku account and confirm the exact app serving `api.alpinegrooveguide.com`. Confirm the Heroku PostgreSQL attachment used as `DATABASE_URL`, its current state and tier, the current release/source SHA, and whether GitHub automatic deployment is enabled. Never paste database URLs, credentials or MFA codes into chat, logs, or GitHub.
- Confirm the production app has an appropriate backup/recovery mechanism. Capture a current backup using the correct app/database and confirm completion (and recovery availability) before making any production schema changes. Avoid assuming all tiers have the same CLI/backup workflow. Do not create paid resources without approval.
- Use a scoped read-only query to record counts of existing users, artists and events, approved/pending counts, known artist/venue/event IDs and relevant current public API results. Record migration names from `knex_migrations`, and check for schema drift and migration locks. No private user details are needed in the release record.
- Compare the ledger with this candidate's migrations and base, not with an old checkout. Unexpected missing, modified or partially applied migrations, unverified production target, backup failure, or a slug collision stop the release until understood.
- Run CI from the exact candidate SHA: Node 24, `npm ci`, `npm test`, `npm run test:integration`. Rehearse against an isolated PostgreSQL-compatible instance and, where an existing authorized staging database is available, actual PostgreSQL with production-compatible schema. Do not point fixture tests at production or use real mail/S3 credentials.

## 2. Apply and verify schema before serving candidate code

Expected new migrations in this PR (verify actual pending list; do not blanket-run unknown changes):

- `20260723090000_add_explicit_newsletter_consent.js`: nullable user consent timestamp and region; **does not opt existing users in**.
- `20261223050000_create_profile_claim_requests.js`: new review table, foreign keys and unique pending request per profile/user.
- `20261223090100_repair_nick_davey_legacy_slug.js`: forward-only guarded repair for exactly artist ID 496; unchanged owner, image and event IDs. Check the existing identity plus canonical collision before applying. A no-op is valid when conditions don't match; investigate rather than force a repair.

The current `Procfile` has only the web process. `npm run migrate` is a Knex migrate:latest command; the production config selects the app's `DATABASE_URL` via `NODE_ENV=production`. **Running the command in a one-off dyno from the currently deployed old slug cannot apply files it does not contain.** Use an audited migration-only execution of the exact reviewed candidate with secure authorized database access, or prepare/test a Heroku release phase for that candidate before deployment. No migration command should target the app until the target and exact pending set, backup, and candidate are verified. Do not move database credentials outside their authorized environment.

If using a release phase rather than a separate schema migration runner, review the candidate Procfile, test the release process with staging and hold unrelated config/add-on changes until the release is checked. Heroku documents that a failed release phase normally leaves the previous release running, but later add-on config releases may use the newly built artifact without rerunning release tasks. If a release fails, stop and explicitly inspect release state/ledger; don't trigger unrelated config changes. Use normal Knex migration locking; do not manually unlock until the original migration process is verified stopped.

Verify all expected migrations recorded, required columns/table/index present, counts/references consistent, and the old public calendar still responds. Do not backfill consent. If code fails before schema completion, do not start the community backend; the existing frontend can remain in compatibility mode. Keep Moondog automation PR #33 and its publish flags separate from this release.

## 3. Deploy and verify

Use the verified Heroku deployment method and exact reviewed source; record release number and SHA. Run quick public checks: Colorado Springs day, distinct same-day Red Rocks time slots, event details/images, correct region and weekly poster/guide, public profile and saved/follow states. Verify public API succeeds. With the authorized AGG manager account (secure sign-in if needed), verify admin queue/summary, regular versus administrator access, existing profile/event visibility, and claims/consent endpoints. New signup/Google, claims, edits, email and storage operations should be rehearsed on isolated fixtures or a separate authorized test environment; don't make fabricated public listings, upload unnecessary images, send approval receipts, or contact subscribers to prove a release. Check newsletter recipient **preview** uses explicit opt-in and region; do not send actual mail.

If production behavior breaks, capture relevant sanitized errors, stop additional mutations, and prefer a code rollback to the previously verified release. Keep additive schema in place unless there is a specific reviewed recovery reason. Rolling back the old server reintroduces legacy newsletter behavior, so keep newsletter sending paused. A database restore overwrites destination data and may discard new work; it is a last-resort recovery action, not a routine rollback. Verify public and authorized admin behavior again after rollback.

References: [Heroku release phase](https://devcenter.heroku.com/articles/release-phase), [Heroku releases](https://devcenter.heroku.com/articles/releases), [Heroku PGBackups](https://devcenter.heroku.com/articles/heroku-postgres-backups). See [community-testing.md](community-testing.md) for the test suite's scope and limits.

## Done criteria

Production app and backup verified; exact expected migrations applied; candidate Heroku release healthy; existing users, artist/venue links, events and images preserved; authenticated administrative and public smoke checks complete; no newsletter broadcast; no unapproved external uploads, receipts or data deletion. Otherwise keep the deployment gated and document the specific remaining check.
