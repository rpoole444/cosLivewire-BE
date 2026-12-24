# Community release regression suite

Use Node 24 and `npm ci` (the existing SQLite tests require their native add-on).
Then run `npm test` and `npm run test:integration`. GitHub Actions runs both.
The integration suite uses a new in-memory PostgreSQL-compatible PGlite engine
and loopback-only disposable HTTP and database listeners with ephemeral ports.
Test identities and fixture records never leave that database. Routes are real
except external file storage and email transport, which are stubs. Do not point
these tests at a deployed API, credentials, or a shared database.

Coverage:
- Claim moderation, competing requests, visibility and references; narrow legacy
  slug migration; missing and restored consent/claims schema on the real routers.
- Missing consent columns fail closed for both new and legacy send endpoints;
  legacy unsubscribe still works. Admin summary returns 500 without the claims
  table, so apply and verify migrations before deploying the backend.
- Region/date query, private information redaction, pending-public visibility,
  edit/delete authorization before upload storage, venue-owner/claimed-artist/admin edit rights,
  rechecked authorization after upload, shared file preservation, replacement-only cleanup
  after an unsuccessful edit or late authorization loss.
- Profile-import access and ownership, manual stage/accept/promote, sequential
  promotion replay and fingerprint-based duplicate handling (not concurrent
  workers), hidden pending records, repeated bulk and single-event approval and notification
  idempotence including overlapping requests, legitimate unapprove/reapprove transitions,
  consent revoked between two stub mail deliveries.
- The existing pure and SQLite regression tests still run separately.

These tests do not exercise real OAuth, email delivery, S3 permissions,
browser interactions, multiple production PostgreSQL connections, payment
flows, or actual Heroku release behavior. Treat them as a release gate,
not a substitute for authenticated production smoke tests after deployment.
