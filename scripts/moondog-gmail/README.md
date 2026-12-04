# Moondog Gmail staging
This private, optional Apps Script checks the authenticated Moondog newsletter in a Gmail account and stages its listings in the existing Alpine Groove Guide review flow. It stages by default; clean-event publishing requires separate backend and private-script opt-ins. It tries the newest revision of an edition and retries if the API does not accept it. Promotions and changes to a published listing remain under the existing admin review. Do not share the Apps Script project or paste credentials into chat or code.
 
1. Complete [isolated API verification](../../docs/moondog-newsletter-automation.md)
   first. That check uses a synthetic newsletter and a separate database. Both
   backend migrations are required, including for stage-only operation.
2. In the Gmail account that receives the newsletter, create a **private**
   Google Apps Script project. Copy in `Code.gs` and the supplied
   `appsscript.json` manifest (enable manifest visibility under Project Settings).
   With a standard Google Cloud project, enable the Gmail API there too.
   The Gmail permission is read-only; the script restricts its reads to the
   Moondog sender and subject. A dedicated subscribed mailbox is an option.
3. Run `previewMoondogInbox` before configuring API access. Inspect the output
   for the expected edition date and correction flag. It reads matching
   message headers only: it does not call any API endpoint, submit listings,
   report listing counts, or mark messages processed.
4. The checked-in `stageMoondogInbox` is pinned to the **production** API and
   can create real review rows. Do not run it for staging. For the explicitly
   authorized production pilot, first verify the production release and both
   migrations. Configure a separate production `MOONDOG_AUTOMATION_TOKEN`
   (32–128 base64url characters). Under Project Settings → Script Properties,
   set `MOONDOG_INTAKE_URL` to
   `https://api.alpinegrooveguide.com/api/imports/automation/moondog/stage`
   and `MOONDOG_INTAKE_TOKEN` to the same production secret. Never put it in
   source code. Keep `MOONDOG_AUTOMATION_PUBLISH_ENABLED` off, set
   `MOONDOG_INTAKE_MODE=stage`, and enable the staging-write switch only
   when ready for the real pilot.
5. Confirm the metadata preview shows the intended unprocessed edition(s).
   Run `stageMoondogInbox` once, inspect the real review queue, replay safely,
   and confirm no event was published before adding an installable time
   trigger (hourly is enough). The function does not follow redirects or
   send unrelated mail, removes URLs, and ignores editions outside the last
   seven Denver calendar days.
6. If a run fails, check Apps Script and hosting logs. To pause, remove the
   trigger or switch staging writes off. Rotate the scoped token in both
   services if exposed. Review possible duplicates and corrections; do not
   promote a second copy of a show already live.

See [Google’s Advanced Gmail service](https://developers.google.com/apps-script/advanced/gmail) and [installable time-driven triggers](https://developers.google.com/apps-script/guides/triggers/installable#time-driven_triggers).

Optional production opt-in: after staging verification, set the private script property `MOONDOG_INTAKE_MODE=publish_clean` and backend `MOONDOG_AUTOMATION_PUBLISH_ENABLED=true`. Only aligned DKIM/DMARC and a matching authenticated Mailchimp tenant envelope allow that mode for a normal edition. Corrections and editions that do not meet the stronger delivery check are still staging-only.
