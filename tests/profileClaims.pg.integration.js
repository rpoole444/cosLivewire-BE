// Run against a disposable in-memory PostgreSQL engine, never production.
// NODE_PATH may point to an isolated installation of @electric-sql/pglite and @electric-sql/pglite-socket.
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');
const { PGLiteSocketServer } = require('@electric-sql/pglite-socket');
const knex = require('knex');
const express = require('express');
const path = require('node:path');

(async () => {
  const db = await PGlite.create();
  const port = 33583;
  const server = new PGLiteSocketServer({ db, host: '127.0.0.1', port });
  await server.start();
  const k = knex({
    client: 'pg', connection: { host: '127.0.0.1', port, user: 'postgres', database: 'postgres' },
    pool: { min: 0, max: 1 }, migrations: { directory: path.resolve(__dirname, '../db/migrations') },
  });
  let api;
  try {
    const [, migrations] = await k.migrate.latest();
    console.log('Migrations applied to isolated DB:', migrations.length);
    const users = await k('users').insert([
      { email: 'guest1@example.test', first_name: 'Guest', last_name: 'One', password: 'local-fixture' },
      { email: 'guest2@example.test', first_name: 'Guest', last_name: 'Two', password: 'local-fixture' },
      { email: 'admin@example.test', first_name: 'Test', last_name: 'Admin', password: 'local-fixture', is_admin: true },
    ]).returning('*');
    const [requester, competitor, admin] = users;
    const originalImage = 'https://images.example.test/venue.png';
    const [profile] = await k('artists').insert({
      display_name: 'Fixture Venue', slug: 'fixture-venue', profile_type: 'venue',
      is_shell: true, is_approved: true, is_listed: true, user_id: null,
      profile_image: originalImage, venue_city: 'Colorado Springs', venue_address: '100 Fixture St',
      home_region: 'colorado-springs',
    }).returning('*');
    const [event] = await k('events').insert({
      title: 'Fixture Show', slug: 'fixture-show', description: 'Local fixture', location: 'Fixture Venue',
      venue_name: 'Fixture Venue', venue_profile_id: profile.id, user_id: admin.id,
      date: '2027-01-15', start_time: '19:00:00', end_time: '21:00:00', is_approved: true,
      poster: originalImage,
    }).returning('*');
    const [owned] = await k('artists').insert({
      display_name: 'Owned Venue', slug: 'owned-venue', profile_type: 'venue',
      is_shell: false, is_approved: true, is_listed: true, user_id: admin.id,
    }).returning('*');

    // Force app and auth helpers to use only this in-memory fixture database.
    const dbPath = require.resolve('../db/knex');
    require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: k };
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      req.user = users.find((u) => u.id === Number(req.headers['x-local-fixture-user']));
      req.isAuthenticated = () => Boolean(req.user);
      next();
    });
    // Use the actual mounted artist router; replace only file storage and email
    // infrastructure so this test cannot upload or send anything externally.
    const multerS3Path = require.resolve('multer-s3');
    const memoryStorage = () => require('multer').memoryStorage();
    memoryStorage.AUTO_CONTENT_TYPE = () => {};
    require.cache[multerS3Path] = { id: multerS3Path, filename: multerS3Path, loaded: true, exports: memoryStorage };
    const mailerPath = require.resolve('../models/mailer');
    const noMail = () => { throw new Error('Fixture must not send email'); };
    require.cache[mailerPath] = { id: mailerPath, filename: mailerPath, loaded: true, exports: {
      sendBookingInquiryEmail: noMail, sendVenueBookingRequestEmail: noMail,
      sendProfileCreatedEmail: noMail, sendProfileReviewedEmail: noMail,
    } };
    app.use('/api/artists', require('../routes/artistRouter'));
    api = app.listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => { api.once('listening', resolve); api.once('error', reject); });
    const base = 'http://127.0.0.1:' + api.address().port + '/api/artists/profile-claims';
    const request = async (url, { method = 'GET', user, body } = {}) => {
      const response = await fetch(base + url, {
        method, headers: { 'content-type': 'application/json', ...(user ? { 'x-local-fixture-user': String(user.id) } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return { status: response.status, body: await response.json() };
    };
    const payload = { relationship: 'Venue manager', note: 'Contact via established venue website.' };
    const submit = (user, body = payload, slug = 'fixture-venue') => request('/' + slug, { method: 'POST', user, body });
    const review = (id, user, decision, notes = 'Independently verified via existing contact.') =>
      request('/admin/' + id + '/review', { method: 'POST', user, body: { decision, admin_notes: notes } });
    assert.equal((await submit(null)).status, 401);
    assert.equal((await submit(requester, { relationship: 'Owner' })).status, 400);
    assert.equal((await submit(requester, { relationship: 'Owner', evidence_url: 'javascript:alert(1)' })).status, 400);
    assert.equal((await submit(requester, payload, owned.slug)).status, 409);
    const oldForm = new FormData();
    oldForm.append('display_name', 'Fixture Venue');
    oldForm.append('contact_email', 'not-an-owner@example.test');
    oldForm.append('profile_type', 'venue');
    oldForm.append('venue_address', '100 Fake St');
    oldForm.append('venue_city', 'Fake City');
    oldForm.append('slug', 'fixture-venue');
    oldForm.append('genres', '[]');
    oldForm.append('profile_image', new Blob([new Uint8Array([137,80,78,71])], { type: 'image/png' }), 'fixture.png');
    const bypass = await fetch(base.replace('/profile-claims', ''), {
      method: 'POST', headers: { 'x-local-fixture-user': String(requester.id) }, body: oldForm,
    });
    assert.equal(bypass.status, 409);
    assert.equal((await bypass.json()).code, 'profile_claim_required');
    assert.equal((await k('artists').where({ id: profile.id }).first()).user_id, null);

    const first = await submit(requester);
    assert.equal(first.status, 201);
    const replay = await submit(requester);
    assert.equal(replay.status, 200);
    assert.equal(replay.body.id, first.body.id);
    const second = await submit(competitor);
    assert.equal(second.status, 201);
    const mine = await request('/mine', { user: requester });
    assert.equal(mine.status, 200);
    assert.deepEqual(mine.body.map((c) => c.id), [first.body.id]);
    assert.equal((await request('/admin/pending', { user: requester })).status, 403);
    assert.equal((await review(first.body.id, requester, 'approve')).status, 403);
    assert.equal((await review(first.body.id, admin, 'approve', '')).status, 400);

    const before = await k('artists').where({ id: profile.id }).first();
    assert.equal(before.is_shell, true);
    assert.equal(before.user_id, null);
    assert.equal(before.is_approved, true);
    assert.equal(before.profile_image, originalImage);
    assert.equal((await k('events').where({ id: event.id }).first()).venue_profile_id, profile.id);

    assert.equal((await review(second.body.id, admin, 'decline', 'Unable to verify')).status, 200);
    const retry = await submit(competitor);
    assert.equal(retry.status, 201);
    assert.notEqual(retry.body.id, second.body.id);
    assert.equal((await k('artists').where({ id: profile.id }).first()).user_id, null);
    assert.equal((await request('/admin/pending', { user: admin })).body.length, 2);

    const approved = await review(first.body.id, admin, 'approve');
    assert.equal(approved.status, 200);
    assert.equal(approved.body.status, 'approved');
    assert.equal((await review(retry.body.id, admin, 'approve')).status, 409);
    assert.equal((await review(first.body.id, admin, 'approve')).status, 409);
    assert.equal((await submit(competitor)).status, 409);
    assert.equal((await request('/admin/pending', { user: admin })).body.length, 0);
    const after = await k('artists').where({ id: profile.id }).first();
    assert.equal(after.user_id, requester.id);
    assert.equal(after.is_shell, false);
    assert.equal(after.is_approved, true);
    assert.equal(after.is_listed, true);
    for (const field of ['id', 'slug', 'display_name', 'profile_image', 'venue_address', 'venue_city', 'home_region']) {
      assert.equal(after[field], before[field]);
    }
    const afterEvent = await k('events').where({ id: event.id }).first();
    assert.equal(afterEvent.venue_profile_id, profile.id);
    assert.equal(afterEvent.poster, originalImage);
    assert.equal(afterEvent.is_approved, true);
    assert.equal((await k('profile_claim_requests').where({ id: retry.body.id }).first()).status, 'declined');
    console.log('Ownership claim integration passed: authentication, evidence, idempotence, decline/retry, approval, competing claims, stable event and photo references.');
  } finally {
    if (api) await new Promise(resolve => api.close(resolve));
    await k.destroy();
    await server.stop();
    await db.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
