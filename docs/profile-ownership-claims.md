# Review-first profile ownership claims

An imported/unclaimed public profile continues to serve its original page and events when a person requests ownership. The claimant supplies a relationship to the profile and either a verification note or an HTTP(S) evidence URL. The claim is private to the requester and admins until approval (a claim does not verify ownership on its own).

## Endpoints

- `POST /api/artists/profile-claims/:slug` (authenticated JSON): `relationship` (required), `evidence_url` or `note` (at least one required). A retry of a pending request is idempotent. An already-owned profile is rejected.
- `GET /api/artists/profile-claims/mine` (authenticated): only the signed-in claimant's requests.
- `GET /api/artists/profile-claims/admin/pending` (admin): pending requests with identity and existing public profile contact details.
- `POST /api/artists/profile-claims/admin/:id/review` (admin): `decision: "approve" | "decline"` and required `admin_notes` (claimant-visible; avoid sensitive details). Verify independently using an established contact/channel before approval.

Upon approval, only the original profile's ownership, shell and access flags change. Its ID, slug, public information, poster and event links remain. Competing still-pending claims are declined atomically. A declined applicant can resubmit when the profile remains unclaimed. The regular profile creation endpoint now refuses matching public shells; it cannot directly take them over. Existing malformed legacy slugs are not changed by this migration; new profile slugs must use lowercase alphanumeric segments separated by single hyphens.

## Release order and test

Apply the additive migration `20261223050000_create_profile_claim_requests.js` before deploying this backend (admin summary and ownership routes depend on the new table). Do not attempt manual production claims or overwrite the existing shell to work around missing endpoints. Then deploy the compatible frontend role/claim forms and admin ownership review. No data backfill or destructive S3 cleanup is included. Old event posters are preserved on replacement since they may be referenced by other events/profiles; eventual orphan collection requires a separate inventory and explicit review.

The existing package test suite should pass. An isolated PostgreSQL route integration test uses `@electric-sql/pglite` and `@electric-sql/pglite-socket` (optional, installed in a separate directory; set NODE_PATH to its node_modules, or install locally without saving). Run `node tests/profileClaims.pg.integration.js`. It applies all migrations in memory, mocks uploads and mail, then exercises the actual mounted artist router with local fixture users. It tests legacy takeover rejection, authenticated request/replay/review and decline/retry, competing claims, and unchanged public and event references; never target production.
