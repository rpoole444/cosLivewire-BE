const assert = require('node:assert/strict');
const express = require('express');
const knex = require('knex');
const baseMigration = require('../db/migrations/20260628080000_add_newsletter_unsubscribe_to_users');
const migration = require('../db/migrations/20260723090000_add_explicit_newsletter_consent');
const { createNewsletterRouter } = require('../routes/newsletterRouter');

(async () => {
  const db = knex({ client: 'sqlite3', connection: ':memory:', useNullAsDefault: true });
  let server;
  try {
    await db.schema.createTable('users', (t) => {
      t.integer('id').primary();
      t.string('email').notNullable();
    });
    await baseMigration.up(db);
    await db('users').insert([
      { id: 1, email: 'fan@example.test', newsletter_opt_out_at: null, newsletter_unsubscribe_token: null },
      { id: 2, email: 'optedout@example.test', newsletter_opt_out_at: '2026-06-01 10:00:00', newsletter_unsubscribe_token: 'old-token' },
      { id: 3, email: 'denver@example.test', newsletter_opt_out_at: null, newsletter_unsubscribe_token: null },
      { id: 4, email: 'all@example.test', newsletter_opt_out_at: null, newsletter_unsubscribe_token: null },
      { id: 5, email: 'neverconsented@example.test', newsletter_opt_out_at: null, newsletter_unsubscribe_token: null },
      { id: 6, email: 'duplicate@example.test', newsletter_opt_out_at: null, newsletter_unsubscribe_token: null },
      { id: 7, email: 'Duplicate@example.test', newsletter_opt_out_at: null, newsletter_unsubscribe_token: null },
    ]);
    await migration.up(db);
    assert.equal(await db('users').whereNotNull('newsletter_opt_in_at').count('id as count').first().then((x) => Number(x.count)), 0);
    assert.equal((await db('users').where({ id: 2 }).first()).newsletter_opt_out_at, '2026-06-01 10:00:00');

    const sent = [];
    const app = express();
    app.use(express.json());
    // Only test fixtures supply identities. The real route uses Passport.
    app.use((req, _res, next) => {
      const id = Number(req.get('X-Test-User'));
      req.user = id ? { id, is_admin: id === 99 } : undefined;
      req.isAuthenticated = () => Boolean(id);
      next();
    });
    app.use('/api/auth/newsletter', createNewsletterRouter({
      db,
      sendNewsletterEmail: async (data) => sent.push(data),
      unsubscribeUrl: (token) => `https://example.test/unsubscribe/${token}`,
    }));
    server = await new Promise((resolve, reject) => {
      const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
      listener.on('error', reject);
    });
    const base = `http://127.0.0.1:${server.address().port}/api/auth/newsletter`;
    async function api(path, { method = 'GET', user = 0, body } = {}) {
      const response = await fetch(base + path, {
        method,
        headers: { 'X-Test-User': String(user), 'Content-Type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return { status: response.status, body: await response.json() };
    }
    const preferences = (user, subscribed, region) => api('/preferences', {
      method: 'PUT', user, body: { subscribed, region, user_id: 2 },
    });
    const newsletter = (region, dry_run = true, user = 99, path = '/opt-in') => api(path, {
      method: 'POST', user, body: { subject: 'Guide', message: 'Upcoming shows', dry_run, ...(region ? { region } : {}) },
    });

    assert.equal((await api('/preferences')).status, 401);
    assert.deepEqual(await api('/preferences', { user: 1 }), {
      status: 200, body: { subscribed: false, region: 'colorado-springs' },
    });
    assert.equal((await newsletter(undefined)).body.recipient_count, 0);
    const initialPreview = await newsletter(undefined, true, 99, '/');
    assert.equal(initialPreview.body.opt_in_only, true);
    assert.equal(initialPreview.body.region, 'all-front-range');
    assert.equal(initialPreview.body.recipient_count, 0);
    assert.equal((await newsletter(undefined, true, 1)).status, 403);
    for (const [subscribed, region] of [['true', 'denver'], [true, 'all'], [undefined, 'denver']]) {
      assert.equal((await preferences(1, subscribed, region)).status, 400);
    }
    assert.equal((await newsletter('fake-region')).status, 400);
    assert.deepEqual(await preferences(1, true, 'colorado-springs'), {
      status: 200, body: { subscribed: true, region: 'colorado-springs' },
    });
    assert.equal((await db('users').where({ id: 2 }).first()).newsletter_opt_out_at, '2026-06-01 10:00:00');
    assert.equal((await preferences(3, true, 'denver')).status, 200);
    assert.equal((await preferences(4, true, 'all-front-range')).status, 200);
    assert.equal((await preferences(6, true, 'denver')).status, 200);
    assert.equal((await preferences(7, true, 'denver')).status, 200);
    const localPreview = await newsletter('colorado-springs');
    assert.equal(localPreview.body.recipient_count, 2);
    assert.equal(localPreview.body.opt_in_only, true);
    assert.equal(localPreview.body.region, 'colorado-springs');
    assert.equal((await newsletter('denver')).body.recipient_count, 3);
    assert.equal((await newsletter(undefined)).body.recipient_count, 4);
    assert.equal(sent.length, 0);
    assert.equal((await db('users').where({ id: 1 }).first()).newsletter_unsubscribe_token, null);

    // This is a stub mailer; no real email provider is involved.
    const delivered = await newsletter('colorado-springs', false);
    assert.equal(delivered.body.sent_count, 2);
    assert.equal(delivered.body.opt_in_only, true);
    assert.equal(delivered.body.region, 'colorado-springs');
    assert.deepEqual(sent.map((x) => x.to).sort(), ['all@example.test', 'fan@example.test']);
    const token = sent.find((x) => x.to === 'fan@example.test').unsubscribeUrl.split('/').pop();
    assert.match(token, /^[a-f0-9]{64}$/);
    assert.equal((await api('/unsubscribe/' + token, { method: 'POST' })).status, 200);
    assert.equal((await api('/unsubscribe/old-token', { method: 'POST' })).status, 200);
    assert.equal((await api('/unsubscribe/bogus', { method: 'POST' })).status, 404);
    assert.equal((await newsletter('colorado-springs')).body.recipient_count, 1);
    assert.equal((await api('/preferences', { user: 1 })).body.subscribed, false);
    assert.equal((await preferences(1, true, 'pueblo-area')).body.subscribed, true);
    assert.equal((await newsletter('pueblo-area')).body.recipient_count, 2);
    assert.equal((await newsletter('colorado-springs')).body.recipient_count, 1);
    assert.equal((await preferences(1, false, 'pueblo-area')).body.subscribed, false);
    assert.equal((await newsletter('pueblo-area')).body.recipient_count, 1);
    assert.equal((await preferences(2, true, 'denver')).body.subscribed, true);
    assert.equal((await db('users').where({ id: 2 }).first()).newsletter_unsubscribe_token, 'old-token');
    await migration.down(db);
    assert.equal(await db.schema.hasColumn('users', 'newsletter_opt_in_at'), false);
    assert.equal(await db.schema.hasColumn('users', 'newsletter_opt_out_at'), true);
    assert.equal(await db.schema.hasColumn('users', 'newsletter_unsubscribe_token'), true);
    console.log('newsletter consent, region, preview, delivery-stub, unsubscribe HTTP fixtures passed.');
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    await db.destroy();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
