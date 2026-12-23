// Runs the real HTTP routers against a disposable PostgreSQL-compatible WASM database.
// No production DB credentials, S3 writes or mail provider are used.
const assert = require('node:assert/strict');
const express = require('express');
const multer = require('multer');
const knex = require('knex');
const path = require('node:path');
const { PGlite } = require('@electric-sql/pglite');
const { PGLiteSocketServer } = require('@electric-sql/pglite-socket');
const { createNewsletterRouter } = require('../routes/newsletterRouter');
const newsletterMigration = require('../db/migrations/20260723090000_add_explicit_newsletter_consent');
const ownershipMigration = require('../db/migrations/20261223050000_create_profile_claim_requests');

const registerStub = (modulePath, exports) => {
  require.cache[modulePath] = { id: modulePath, filename: modulePath, loaded: true, exports };
};
const oldPoster = 'https://fixture-bucket.s3.us-east-1.amazonaws.com/events/shared.png';
const mailCalls = [];
const deletes = [];
const uploads = [];
const capture = (type) => async (...args) => { mailCalls.push({ type, args }); };

(async () => {
  const db = await PGlite.create();
  const pg = new PGLiteSocketServer({ db, host: '127.0.0.1', port: 0 });
  let k, api;
  let revokeBeforeDelivery = false;
  let afterFixtureUpload = null;
  try {
    await pg.start();
    const port = Number(pg.getServerConn().split(':').at(-1));
    assert.ok(port > 0);
    k = knex({
      client: 'pg', connection: { host: '127.0.0.1', port, user: 'postgres', database: 'postgres' },
      pool: { min: 0, max: 1 }, migrations: { directory: path.resolve(__dirname, '../db/migrations') },
    });
    const [, migrations] = await k.migrate.latest();
    assert.ok(migrations.some((name) => name.includes('newsletter_consent')));
    assert.ok(migrations.some((name) => name.includes('profile_claim_requests')));
    const users = await k('users').insert([
      { email: 'submitter@example.test', first_name: 'Fixture', last_name: 'Submitter', password: 'fixture' },
      { email: 'other@example.test', first_name: 'Other', last_name: 'Fixture', password: 'fixture', newsletter_unsubscribe_token: 'fixture-legacy-token' },
      { email: 'admin@example.test', first_name: 'Fixture', last_name: 'Admin', password: 'fixture', is_admin: true },
      { email: 'fan@example.test', first_name: 'Fixture', last_name: 'Fan', password: 'fixture' },
    ]).returning('*');
    const [submitter, other, admin, fan] = users;
    const [artist, venue] = await k('artists').insert([
      { display_name: 'Fixture Artist', slug: 'fixture-artist', profile_type: 'artist', is_approved: true, is_listed: true, user_id: submitter.id },
      { display_name: 'Fixture Venue', slug: 'fixture-venue', profile_type: 'venue', is_approved: true, is_listed: true, user_id: other.id,
        venue_address: '10 Fixture St', venue_city: 'Colorado Springs', profile_image: oldPoster },
    ]).returning('*');
    const [publicEvent, sibling, pending, claimedOnly] = await k('events').insert([
      { title: 'Primary Fixture Show', slug: 'primary-fixture-show', user_id: submitter.id, is_approved: true,
        venue_profile_id: venue.id, region: 'colorado-springs', poster: oldPoster },
      { title: 'Sibling Show', slug: 'sibling-show', user_id: other.id, is_approved: true,
        venue_profile_id: venue.id, region: 'denver', poster: oldPoster },
      { title: 'Pending Fixture Show', slug: 'pending-fixture-show', user_id: submitter.id, is_approved: false,
        artist_profile_id: artist.id, region: 'colorado-springs', poster: oldPoster },
      { title: 'Claimed Artist Show', slug: 'claimed-artist-show', user_id: admin.id, is_approved: true,
        artist_profile_id: artist.id, region: 'denver', poster: oldPoster },
    ].map((event) => ({ description: 'Fixture only', location: 'Fixture Venue', date: '2027-03-01',
      start_time: '18:00:00', end_time: '20:00:00', ...event }))).returning('*');

    registerStub(require.resolve('../db/knex'), k);
    const noS3 = {
      S3Client: class { async send(command) { deletes.push(command.input); } },
      DeleteObjectCommand: class { constructor(input) { this.input = input; } },
    };
    registerStub(require.resolve('@aws-sdk/client-s3'), noS3);
    const storage = (options) => {
      const memory = multer.memoryStorage();
      return {
        _handleFile(req, file, cb) {
          memory._handleFile(req, file, (err, info) => {
            if (err) return cb(err);
            options.key(req, file, async (keyError, key) => {
              if (keyError) return cb(keyError);
              uploads.push(key);
              try {
                if (afterFixtureUpload) await afterFixtureUpload();
                cb(null, { ...info, key });
              } catch (failure) { cb(failure); }
            });
          });
        },
        _removeFile: memory._removeFile.bind(memory),
      };
    };
    storage.AUTO_CONTENT_TYPE = () => {};
    registerStub(require.resolve('multer-s3'), storage);
    const mailer = {};
    for (const name of ['sendEventReceiptEmail', 'sendEventApprovedEmail', 'sendEventRejectedEmail',
      'sendEventSubmissionDigestEmail', 'sendClaimSubmittedEmail', 'sendClaimReviewedEmail',
      'sendBookingInquiryEmail', 'sendVenueBookingRequestEmail', 'sendProfileCreatedEmail',
      'sendProfileReviewedEmail', 'sendImportBatchSummaryEmail']) mailer[name] = capture(name);
    registerStub(require.resolve('../models/mailer'), mailer);
    process.env.AWS_S3_BUCKET_NAME = 'fixture-bucket';
    process.env.AWS_REGION = 'us-east-1';

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.user = users.find((u) => u.id === Number(req.get('x-local-fixture-user')));
      req.isAuthenticated = () => Boolean(req.user);
      next();
    });
    app.use('/api/events', require('../routes/eventRouter'));
    app.use('/api/imports', require('../routes/importsRouter'));
    app.use('/api/artists', require('../routes/artistRouter'));
    app.use('/api/auth/newsletter', createNewsletterRouter({
      db: k, sendNewsletterEmail: async (message) => {
        await capture('newsletter')(message);
        if (revokeBeforeDelivery && message.to === submitter.email) {
          await k('users').where({ id: fan.id }).update({ newsletter_opt_out_at: k.fn.now() });
        }
      },
      unsubscribeUrl: (token) => 'https://example.test/unsubscribe/' + token,
    }));
    api = app.listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => { api.once('listening', resolve); api.once('error', reject); });
    const base = 'http://127.0.0.1:' + api.address().port;
    async function request(url, { method = 'GET', user, body } = {}) {
      const response = await fetch(base + url, {
        method, headers: { ...(body instanceof FormData ? {} : { 'content-type': 'application/json' }),
          ...(user ? { 'x-local-fixture-user': String(user.id) } : {}) },
        ...(body == null ? {} : { body: body instanceof FormData ? body : JSON.stringify(body) }),
      });
      const text = await response.text();
      return { status: response.status, body: text ? JSON.parse(text) : null };
    }
    const events = '/api/events';
    const summary = () => request(events + '/admin/summary', { user: admin });
    const newsletters = '/api/auth/newsletter';
    const newsletter = (path, dryRun) => request(newsletters + path, { user: admin, method: 'POST',
      body: { subject: 'Fixture', message: 'Fixture only', region: 'colorado-springs', dry_run: dryRun } });

    // Intentionally remove the two additive migrations inside this disposable DB
    // to prove how the current binary behaves if deployed before its schema.
    await ownershipMigration.down(k);
    await newsletterMigration.down(k);
    // These are deliberate failed migration scenarios; collect route diagnostics
    // and check the exact missing-schema error rather than printing stack traces.
    const diagnostics = [];
    const originalError = console.error;
    console.error = (...args) => diagnostics.push(args);
    try {
    assert.equal((await newsletter('/opt-in', true)).status, 500);
    assert.equal((await newsletter('/opt-in', false)).status, 500);
    assert.equal((await newsletter('/', false)).status, 500);
    assert.equal(mailCalls.length, 0, 'missing consent columns must never fall back to broad sends');
    assert.equal((await request(newsletters + '/preferences', { user: fan })).status, 500);
    assert.equal((await request(newsletters + '/unsubscribe/fixture-legacy-token', { method: 'POST' })).status, 200);
    assert.equal((await request('/api/artists/profile-claims/mine', { user: fan })).status, 500);
    assert.equal((await summary()).status, 500, 'deployment gate: admin summary requires the claims table');
    assert.equal((await request(events)).status, 200, 'existing public calendar should still read');
    } finally { console.error = originalError; }
    assert.ok(diagnostics.some((args) => args.some((arg) => arg?.code === '42703')));
    assert.ok(diagnostics.some((args) => args.some((arg) => arg?.code === '42P01')));
    await newsletterMigration.up(k);
    await ownershipMigration.up(k);
    assert.equal((await summary()).status, 200);
    assert.deepEqual((await request(newsletters + '/preferences', { user: fan })).body,
      { subscribed: false, region: 'colorado-springs' });
    assert.equal((await newsletter('/opt-in', true)).body.recipient_count, 0, 'migration does not assume consent');
    assert.ok((await k('users').where({ id: other.id }).first()).newsletter_opt_out_at);
    console.log('Schema gate checks passed: missing-schema sends fail closed; old unsubscribe and calendar remain usable.');

    // The admin summary must count pending ownership independently of existing
    // artist approvals and event claims, without transferring control until review.
    const [shell] = await k('artists').insert({
      display_name: 'Claim Fixture', slug: 'claim-fixture', profile_type: 'venue',
      is_approved: true, is_listed: true, is_shell: true, profile_image: oldPoster,
    }).returning('*');
    const priorCount = (await summary()).body.counts.pending_profiles;
    const claim = await request('/api/artists/profile-claims/' + shell.slug, {
      user: fan, method: 'POST', body: { relationship: 'Fixture booker', note: 'Synthetic fixture evidence.' },
    });
    assert.equal(claim.status, 201);
    assert.equal((await summary()).body.counts.pending_profiles, priorCount + 1);
    assert.equal((await k('artists').where({ id: shell.id }).first()).user_id, null);
    const declined = await request('/api/artists/profile-claims/admin/' + claim.body.id + '/review', {
      user: admin, method: 'POST', body: { decision: 'decline', admin_notes: 'Synthetic fixture.' },
    });
    assert.equal(declined.status, 200);
    assert.equal((await summary()).body.counts.pending_profiles, priorCount);
    assert.equal((await k('artists').where({ id: shell.id }).first()).profile_image, oldPoster);

    // Actually act out a consent revocation between two deliveries. Do not send
    // to the second recipient simply because it was in an earlier snapshot.
    for (const user of [submitter, fan]) {
      const preference = await request(newsletters + '/preferences', {
        user, method: 'PUT', body: { subscribed: true, region: 'colorado-springs' },
      });
      assert.equal(preference.body.subscribed, true);
    }
    assert.equal((await newsletter('/opt-in', true)).body.recipient_count, 2);
    revokeBeforeDelivery = true;
    const delivery = await newsletter('/opt-in', false);
    revokeBeforeDelivery = false;
    assert.equal(delivery.status, 200);
    assert.equal(delivery.body.sent_count, 1);
    assert.equal(delivery.body.skipped_count, 1);
    assert.deepEqual(mailCalls.filter((m) => m.type === 'newsletter').map((m) => m.args[0].to), [submitter.email]);
    assert.equal((await request(newsletters + '/preferences', { user: fan })).body.subscribed, false);
    console.log('Admin ownership summary and consent revocation-before-delivery checks passed.');

    // Public/private route permissions and actual weekly query contract.
    const publicList = await request(events + '?region=colorado-springs&from=2027-03-01&to=2027-03-01&limit=1000');
    assert.equal(publicList.status, 200);
    assert.deepEqual(publicList.body.map((e) => e.id), [publicEvent.id]);
    const detail = (await request(events + '/slug/' + publicEvent.slug)).body;
    assert.equal(detail.can_edit_event, false);
    for (const key of ['user_id', 'user', 'claimed_by_user_email', 'venue_profile_user_id'])
      assert.equal(Object.hasOwn(detail, key), false, 'public response must not expose ' + key);
    assert.equal((await request(events + '/slug/' + pending.slug)).status, 404);
    assert.equal((await request(events + '/' + pending.id, { user: fan })).status, 404);
    assert.equal((await request(events + '/' + pending.id, { user: submitter })).body.can_edit_event, true);
    assert.equal((await request(events + '/' + publicEvent.id, { user: other })).body.can_edit_event, true);
    assert.equal((await request(events + '/review', { user: fan })).status, 403);

    // Actual event edit via multipart; old shared object is never deleted.
    const form = (event = publicEvent) => {
      const data = new FormData();
      for (const [key, value] of Object.entries({
        title: event.title, description: event.description, location: event.location, date: '2027-03-01',
        start_time: '18:00:00', end_time: '20:00:00', venue_name: 'Fixture Venue',
        venue_profile_id: String(venue.id), region: event.region,
      })) data.append(key, value);
      data.append('poster', new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }), 'replacement.png');
      return data;
    };
    assert.equal((await request(events + '/' + publicEvent.id, { method: 'PUT', body: form() })).status, 401);
    assert.equal((await request(events + '/' + publicEvent.id, { user: fan, method: 'PUT', body: form() })).status, 403);
    assert.equal((await request(events + '/999999', { user: submitter, method: 'PUT', body: form() })).status, 404);
    assert.equal((await request(events + '/not-an-id', { user: submitter, method: 'PUT', body: form() })).status, 400);
    assert.equal(uploads.length, 0, 'denied, missing and invalid requests never invoke upload storage');
    assert.equal((await k('events').where({ id: publicEvent.id }).first()).poster, oldPoster);
    const edited = await request(events + '/' + publicEvent.id, { user: submitter, method: 'PUT', body: form() });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    assert.match(edited.body.event.poster, /events\/[^/]+-replacement\.png$/);
    assert.notEqual(edited.body.event.poster, oldPoster);
    assert.equal((await k('events').where({ id: sibling.id }).first()).poster, oldPoster);
    assert.equal((await k('artists').where({ id: venue.id }).first()).profile_image, oldPoster);
    assert.equal(deletes.length, 0, 'the old poster object is referenced by a sibling and venue');
    const invalid = form();
    invalid.set('date', '2027-99-99');
    const editLogs = [];
    console.error = (...args) => editLogs.push(args);
    let broken;
    try {
      broken = await request(events + '/' + publicEvent.id, { user: submitter, method: 'PUT', body: invalid });
    } finally { console.error = originalError; }
    assert.equal(broken.status, 500);
    assert.ok(editLogs.length > 0);
    assert.equal((await k('events').where({ id: publicEvent.id }).first()).poster, edited.body.event.poster);
    assert.equal(deletes.length, 1, 'unused replacement cleaned after failed database edit');
    assert.match(deletes[0].Key, /events\/[^/]+-replacement\.png$/);
    assert.notEqual(deletes[0].Key, 'events/shared.png');
    assert.notEqual(deletes[0].Key, new URL(edited.body.event.poster).pathname.slice(1));
    // Revoke submitter access inside the stub storage callback, to model
    // ownership changing during an authorized upload. The fresh object is
    // removed, and the existing poster and record are not changed.
    afterFixtureUpload = async () => {
      await k('events').where({ id: publicEvent.id }).update({ user_id: other.id });
    };
    const lateDenial = await request(events + '/' + publicEvent.id, { user: submitter, method: 'PUT', body: form() });
    afterFixtureUpload = null;
    assert.equal(lateDenial.status, 403);
    assert.equal(deletes.length, 2);
    assert.equal(deletes.at(-1).Key, uploads.at(-1));
    assert.equal((await k('events').where({ id: publicEvent.id }).first()).poster, edited.body.event.poster);
    await k('events').where({ id: publicEvent.id }).update({ user_id: submitter.id });
    for (const [event, user] of [[publicEvent, other], [sibling, admin], [claimedOnly, submitter]]) {
      const prior = uploads.length;
      assert.equal((await request(events + '/' + event.id, { user, method: 'PUT', body: form(event) })).status, 200);
      assert.equal(uploads.length, prior + 1, 'venue owner, administrator and claimed artist retain edit rights');
    }
    assert.equal(deletes.length, 2, 'successful edits must not delete prior posters');
    assert.equal((await request(events + '/' + publicEvent.id, { user: fan, method: 'DELETE' })).status, 403);
    console.log('Public visibility, region/date filtering, ownership and shared poster edit checks passed.');

    // Actual imported profile workflow: regular fan cannot bulk import; another
    // account cannot choose the submitter's artist profile or edit its batch.
    const imports = '/api/imports';
    const raw = 'Friday, Mar 12\nFixture Venue, Import Fixture Band, 7 p.m.';
    const stage = (user, defaults = {}) => request(imports + '/profile', { user, method: 'POST',
      body: { raw_text: raw, defaults } });
    const batchView = (id, user) => request(imports + '/profile/' + id, { user });
    assert.equal((await stage(fan)).status, 403);
    assert.equal((await stage(other, { artist_profile_id: artist.id })).status, 403);
    const newBatch = await stage(submitter, { artist_profile_id: artist.id, owner_policy: 'personal_calendar' });
    assert.equal(newBatch.status, 201, JSON.stringify(newBatch.body));
    const batchId = newBatch.body.batchId;
    const [staged] = await k('import_events').where({ batch_id: batchId });
    const accept = (eventId, user) => request(imports + '/profile/events/' + eventId + '/accept', { method: 'POST', user });
    const promote = (id, user) => request(imports + '/profile/' + id + '/promote', { method: 'POST', user });
    assert.equal(staged.status, 'pending');
    assert.equal((await batchView(batchId, other)).status, 403);
    assert.equal((await accept(staged.id, other)).status, 403);
    assert.equal((await promote(batchId, submitter)).status, 403);
    assert.equal((await accept(staged.id, submitter)).status, 200);
    assert.equal((await promote(batchId, admin)).body.promoted_count, 1);
    assert.equal((await promote(batchId, admin)).status, 400);
    const imported = await k('events').where({ source_import_event_id: staged.id }).first();
    assert.equal(imported.artist_profile_id, artist.id);
    assert.equal(imported.user_id, submitter.id);
    assert.equal(imported.is_approved, false);
    assert.equal((await request(events + '/slug/' + imported.slug)).status, 404);
    assert.equal((await accept(staged.id, submitter)).status, 400);
    const duplicate = await stage(submitter, { artist_profile_id: artist.id, owner_policy: 'personal_calendar' });
    assert.equal(duplicate.status, 201);
    const duplicateId = duplicate.body.batchId;
    const [duplicateRow] = await k('import_events').where({ batch_id: duplicateId });
    assert.equal(duplicateRow.status, 'rejected');
    assert.match(JSON.stringify(duplicateRow.parse_warnings), /duplicate_existing_event/);
    assert.equal((await accept(duplicateRow.id, submitter)).status, 200); // even if manually accepted, promoter must dedupe
    const duplicatePromotion = await promote(duplicateId, admin);
    assert.equal(duplicatePromotion.status, 200);
    assert.equal(duplicatePromotion.body.promoted_count, 0);
    assert.equal(duplicatePromotion.body.duplicate_skipped_count, 1);
    assert.equal(Number((await k('events').where({ source_fingerprint: imported.source_fingerprint, source: 'profile' }).count('* as count').first()).count), 1);

    // Approval is idempotent in the bulk workflow. Imported records never
    // produce per-event owner mail, while a manual submission does so once.
    const approveBody = { eventIds: [pending.id, imported.id, imported.id], isApproved: true };
    const approve = (user) => request(events + '/review/bulk', { method: 'PUT', user, body: approveBody });
    assert.equal((await approve(submitter)).status, 403);
    const beforeMail = mailCalls.length;
    const approved = await approve(admin);
    assert.equal(approved.status, 200);
    assert.equal(approved.body.updatedCount, 2);
    assert.equal(mailCalls.length, beforeMail + 1);
    assert.equal(mailCalls.at(-1).type, 'sendEventApprovedEmail');
    assert.equal(mailCalls.at(-1).args[0].id, pending.id);
    assert.equal((await approve(admin)).body.updatedCount, 0);
    assert.equal(mailCalls.length, beforeMail + 1);
    assert.equal((await request(events + '/slug/' + imported.slug)).status, 200);
    assert.equal((await summary()).body.counts.pending_events, 0);
    console.log('Import authorization, sequential replay, duplicate promotion, stage-before-publish, and bulk approval mail idempotence passed.');

    const review = (id, isApproved, user = admin) => request(events + '/review/' + id, {
      method: 'PUT', user, body: { isApproved, admin_notes: 'Synthetic moderation fixture.' },
    });
    const previousMail = mailCalls.length;
    assert.equal((await review(pending.id, true, submitter)).status, 403);
    assert.equal((await review(pending.id, 'true')).status, 400);
    assert.equal((await review('bad-id', true)).status, 400);
    assert.equal((await review(999999, true)).status, 404);
    assert.equal((await review(pending.id, true)).body.changed, false);
    assert.equal(mailCalls.length, previousMail, 'no approval receipt for replay of bulk-approved event');
    assert.equal((await review(pending.id, false)).body.changed, true);
    assert.equal(mailCalls.at(-1).type, 'sendEventRejectedEmail');
    assert.equal((await request(events + '/slug/' + pending.slug)).status, 404);
    assert.equal((await review(pending.id, false)).body.changed, false);
    assert.equal(mailCalls.length, previousMail + 1);
    // Two overlapping same-status HTTP requests can generate only one receipt.
    // PGlite uses one DB connection here; the implementation also row-locks
    // the transition in PostgreSQL.
    const results = await Promise.all([review(pending.id, true), review(pending.id, true)]);
    assert.deepEqual(results.map((result) => result.body.changed).sort(), [false, true]);
    assert.equal(mailCalls.length, previousMail + 2);
    assert.equal(mailCalls.at(-1).type, 'sendEventApprovedEmail');
    assert.equal((await request(events + '/slug/' + pending.slug)).status, 200);
    assert.equal((await review(imported.id, false)).body.changed, true);
    const importedMail = mailCalls.length;
    assert.equal((await review(imported.id, true)).body.changed, true);
    assert.equal(mailCalls.length, importedMail, 'imported approvals remain receipt-exempt');
    console.log('Single-event moderation validation, replay, overlapping requests and rejection/reapproval checks passed.');
  } finally {
    if (api) await new Promise((resolve) => api.close(resolve));
    if (k) await k.destroy();
    await pg.stop();
    await db.close();
  }
})().catch((err) => { console.error(err); process.exitCode = 1; });
