# Optional local weekly newsletter

This change defaults all accounts to **not subscribed**. Existing accounts,
including those that opted out or previously received mail, are not opted in
by the migration. Existing unsubscribe tokens and opt-out timestamps are
preserved.

## Safe rollout

1. Apply the additive migration
   `20260723090000_add_explicit_newsletter_consent` before serving the new
   preferences and composer endpoints. It only adds nullable columns.
2. Deploy the matching backend. Existing transactional email code is unchanged.
   The existing admin newsletter route now sends (and previews) only to accounts
   with explicit consent and a valid region, excluding anyone who opted out.
3. Deploy the frontend preferences card (can also deploy first; it stays hidden
   when the endpoint is absent). Users must check the optional newsletter box
   and save their preferences; a signup does not constitute newsletter consent.
4. There is deliberately no scheduled send. If/when an authorized operator
   chooses to send an issue, preview the exact subject, message and region with
   `dry_run: true` before sending. A dry run does not send mail or create tokens.
   The application does not send newsletter messages during any installation,
   migration or preference update.

Do not roll the backend back to the old mass-mail implementation for newsletter
operations. With the new migration present but old code running, the old
composer still uses the older opt-out-only selector. Keep newsletter sends
paused until the new backend is running and verified.

## API shapes (authenticated as the account)

- GET `/api/auth/newsletter/preferences`: `{subscribed: false, region: "colorado-springs"}`
- PUT same path: `{subscribed: true|false, region: "<valid region slug>"}`
  saves only the current account, never sends mail. Explicit re-subscription
  replaces the prior opt-out; an unchecked box does not imply consent.
- POST `/api/auth/newsletter/opt-in` (admin only, capability-specific route): existing
  `{subject, message, preview_text, dry_run}` fields still accepted. Optional
  `region` uses current AGG region slugs. Omitted or `all-front-range` means
  platform-wide recipients (all explicit regional preferences). A specific
  region includes that region plus subscribers who selected the entire Front Range.
  The legacy POST `/api/auth/newsletter` alias uses the same handler on the new backend. Both handlers return `opt_in_only: true` and the requested region on success. A regional composer must use the capability-specific path (rather than sending against the legacy pre-consent backend) and verify the dry-run marker and region before enabling actual send.
- POST `/api/auth/newsletter/unsubscribe/:token`: unchanged public path,
  idempotent and independent of login.

The preference card and API provide the consent and region foundation; weekly
content generation and scheduling are intentionally out of scope. Before
sending the first issue, ensure the existing newsletter copy and footer
reflect the actual opt-in audience and only use approved provider credentials.

## Tests

`node tests/newsletterPreferences.test.js` starts a loopback-only Express API,
applies the original and new migrations to an isolated in-memory database,
and verifies anonymous rejection, no implicit opt-in, current-user scope,
strict boolean and region validation, regional and global deduplication,
dry-run behavior, stub delivery, old-token compatibility, unsubscribe and
explicit re-subscription. No external email provider or production DB is used.
