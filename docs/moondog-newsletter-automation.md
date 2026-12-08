# Moondog newsletter intake pilot

The authenticated endpoint normalizes Moondog Mailchimp plain text, checks dates
and venues, and stages a batch in the existing admin import queue by default.
Only the independent opt-in publish mode can approve clean new events. The existing
manual Moondog and profile imports do not require automation configuration.

## Verify the API on an isolated environment

1. Deploy this branch to a staging backend with a separate PostgreSQL database
   and Redis. Confirm the database target before running migrations. The
   checked-in `Procfile` has only a web process; neither boot nor this repository's
   CI runs migrations. Unless the hosting environment already has a verified
   release job, run `NODE_ENV=production npm run migrate` once in the **staging**
   app, then check `NODE_ENV=production npx knex migrate:status`. Both
   `20260723090000_add_message_identity_to_import_batches.js` and
   `20260724090000_audit_automatic_moondog_publication.js` must be applied
   before the first stage-only request: the staging insert writes a field added
   by the publication audit migration even when publishing is off.
2. Set a unique staging-only `MOONDOG_AUTOMATION_TOKEN` (32–128 base64url
   characters). Keep both write flags off initially. Do not use production
   secrets or real subscriber data in the isolated check.
3. Send a synthetic dated newsletter directly to the staging API with
   `mode: "preview"`. Check the response counts and confirm no batch or public
   event was created. For a clean-match test, seed a synthetic approved venue
   in staging and use its exact name in the fixture.
4. Enable `MOONDOG_AUTOMATION_STAGE_ENABLED=true` **only in staging**. Leave
   `MOONDOG_AUTOMATION_PUBLISH_ENABLED` off. Resend the synthetic request with
   `mode: "stage"`, verify the pending row in the staging admin review queue,
   and replay the same message ID. It should return the same batch ID, write no
   duplicate rows, and publish zero events. Check the staging public calendar
   and event table for the unique fixture title.
5. Verify the production release and migration path separately before enabling
   any real intake. The Gmail bridge's `previewMoondogInbox` is a separate,
   metadata-only check; it does not exercise this API. The checked-in bridge's
   write function is pinned to the production API. Do not run it against a
   supposed staging setup or attempt to point it at another hostname. See
   [the bridge guide](../scripts/moondog-gmail/README.md) for the gated real pilot.

## Verify the partner schedule before handoff

- Identify the intended approved Moondog promoter profile and its slug. In the
  authorized environment, confirm the account behind the profile matches the
  owner resolved for promoted Moondog events. The staged promoter ID alone does
  not establish that link. If ownership cannot be verified, stop before rollout
  or sharing an embed. Do not change ownership to make a test pass.
- With synthetic accounts and a unique future show in isolation, stage and
  advance it through normal review. Verify the show stays out of public views
  until final approval. After approval, check that it appears exactly once
  on the public calendar and in the intended promoter's Upcoming schedule
  (`GET /api/artists/<slug>/schedule?mode=upcoming`). Record the event ID.
- Approve an artist claim in isolation. Verify the artist's schedule gains the
  same ID, the promoter's schedule retains it, and there is still only one
  public calendar entry. Compare fresh responses; the public schedule can
  serve cached or stale results.
- Include an approved non-Moondog event owned by the promoter in this test.
  Upcoming is owner-based, not a Moondog-only feed. If the partner wants a
  curated subset, select the expected event IDs in Top Picks and verify that
  only those selected, approved, upcoming events appear. The embed defaults to
  five shows and supports at most twelve; it is not the full newsletter.
  Preview `/embed/artists/<slug>?mode=top-picks&layout=compact&limit=5`
  only after resolving the correct profile. Share nothing without approval.

## Request

`POST /api/imports/automation/moondog/stage` with a bearer token and JSON:

```json
{
  "message_id": "gmail:stable-original-message-id",
  "issue_date": "2026-11-26",
  "is_correction": false,
  "text": "Plain text of the newsletter",
  "mode": "preview"
}
```

Use the edition's Denver-local calendar date for `issue_date`, not the date
the webhook or job processes the email. Up to seven days of delivery lag are
allowed. Optional `source_url` may identify a standalone public Moondog source,
with no subscriber-specific IDs or contact information. Do not send tracking
URLs. Raw inbox content is not retained; only listing lines and the issue's
review reasons are stored. Keep the same message ID on retries. A new edition
or correction has its own Gmail message ID. Exact duplicates are omitted or
caught by the existing import checks; possible corrections and ambiguities stay
visible in review. No omission or correction removes or changes an existing
public event.

In `stage` mode, status `201` means staged, not published. In `publish_clean`
mode, inspect `publishedCount` to see what was published. `200` may mean
preview, replay, or nothing new to stage; inspect the result fields. Review-only possible clock-time
changes record the existing public event or staged import row in the batch's
`automation_review_lines`. A human should inspect these and, if appropriate,
edit the original listing rather than promote a second row. Retry `5xx` with the original message ID.
Other failures require configuration or source inspection.

## Optional clean-event publishing

Keep the first hosted pilot review-only. An authenticated edition can still
contain a deliberate fictional or non-show entry. Verify that a fresh edition
reaches the normal, non-Trash/non-Spam search and that a correction is visible
through the same route. The bridge carries recognized editorial warnings into
staged review without copying the intro, and the planner holds the entire
edition; question-mark-only billing is held even without an edition warning.
Test those cases with synthetic listings during isolation. Absence of a warning
is not confirmation. Before considering publication, agree an explicit source
signal for editorial exceptions or require independent confirmation for listings,
verify both migrations, and obtain separate rollout approval. Only then set
`MOONDOG_AUTOMATION_PUBLISH_ENABLED=true` on that backend and
`MOONDOG_INTAKE_MODE=publish_clean` in the private verified Gmail bridge.
The request mode is `publish_clean`; ordinary `stage` remains review-only.
Replaying an existing stage-only message cannot change its mode.

The job only inserts a new approved event for a future, warning-free listing
with an approved linked venue, after rechecking public and pending duplicates.
It records the linked event ID and automated publication time, keeps any review
rows pending, and sends no email. Corrected editions are staged for review; it
never overwrites any existing event, claims, times, or profile links. Operators
make a verified correction on the original listing. Clear the publish switch
immediately to stop the job from putting new events on the public calendar.
Clearing it does not remove listings already published.

Local HTTP and SQLite tests exercise staging, publication, replay, the audit
marker, and correction protection. Verify both migrations and concurrent replay
with PostgreSQL and an authorized production-like deployment before enabling
public publishing.
