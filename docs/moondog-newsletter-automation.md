# Moondog newsletter intake pilot

The authenticated endpoint normalizes Moondog Mailchimp plain text, checks dates
and venues, and stages a batch in the existing admin import queue by default.
Only the independent opt-in publish mode can approve clean new events. The existing
manual Moondog and profile imports do not require automation configuration.

## Verification and rollout

1. Apply the import-batch message identity migration in staging.
2. Generate a dedicated machine credential (32–128 base64url characters) and
   configure it on the staging backend as `MOONDOG_AUTOMATION_TOKEN`. Store
   the same credential in the trusted Gmail bridge, never in the frontend,
   source control, logs, or an email. The endpoint is disabled when unset.
3. Only the trusted transport may submit the newsletter. Validate the message
   sender and authentication at the transport, and use the message ID from
   Gmail. Never forward unrelated mailbox content.
4. Run the bridge in preview. Check examples in the counted output against the
   dated source, especially nearby towns, venue aliases,
   matinees, corrected listings, and holiday exceptions. Preview does not stage.
5. When staging is approved, set `MOONDOG_AUTOMATION_STAGE_ENABLED=true` and
   request `mode: "stage"` for a single fresh edition. Compare the admin batch
   with the original newsletter, verify a replay returns the same batch ID, and
   confirm no public-calendar rows were inserted or modified. Revert by
   clearing the stage switch, then revoke the token if intake should stop.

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

Status `201` means staged, not published. `200` may mean preview, replay, or
nothing new to stage; inspect the result fields. Review-only possible clock-time
changes record the existing public event or staged import row in the batch's
`automation_review_lines`. A human should inspect these and, if appropriate,
edit the original listing
rather than promote a second row. Retry `5xx` with the original message ID.
Other failures require configuration or source inspection.

## Optional clean-event publishing

Only after a fresh normal edition and a corrected edition have been verified in
staging, apply the publication audit migration. Explicitly set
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
