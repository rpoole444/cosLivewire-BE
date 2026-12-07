const { test } = require('node:test');
const assert = require('node:assert/strict');
const knexFactory = require('knex');
const express = require('express');
const dayjs = require('dayjs');
const migration = require('../db/migrations/20260723090000_add_message_identity_to_import_batches');
const publicationMigration = require('../db/migrations/20260724090000_audit_automatic_moondog_publication');

const strings = (table, fields) => fields.split(' ').forEach((field) => table.string(field));
const numbers = (table, fields) => fields.split(' ').forEach((field) => table.integer(field));

async function createSchema(db) {
  await db.schema
    .createTable('import_batches', (t) => {
      t.increments('id');
      t.integer('created_by_user_id');
      strings(t, 'source source_name source_url raw_text completed_at');
      t.string('status').defaultTo('pending');
    })
    .createTable('import_events', (t) => {
      t.increments('id');
      strings(t, 'source status venue_name title artist_display start_at date start_time end_time region location address city website website_link description genre age_policy poster raw_block parse_warnings fingerprint accepted_at rejected_at');
      numbers(t, 'batch_id user_id promoter_id artist_profile_id venue_profile_id promoted_event_id accepted_by rejected_by');
    })
    .createTable('artists', (t) => {
      t.increments('id');
      strings(t, 'profile_type display_name deleted_at website home_region profile_image venue_address venue_city venue_state venue_postal_code updated_at slug');
      t.boolean('is_approved');
    })
    .createTable('venue_aliases', (t) => {
      numbers(t, 'venue_profile_id confidence');
      strings(t, 'normalized_alias');
      t.boolean('is_verified');
    })
    .createTable('events', (t) => {
      t.increments('id');
      strings(t, 'source source_label source_fingerprint venue_name title slug date start_time end_time location description website website_link poster region address genre ticket_price age_restriction');
      numbers(t, 'artist_profile_id venue_profile_id user_id source_import_event_id');
      t.boolean('is_approved');
    })
    .createTable('users', (t) => {
      t.increments('id');
      strings(t, 'email first_name last_name');
    });
  await migration.up(db);
  await publicationMigration.up(db);
}

test('Moondog intake previews, stages once, queues corrections and cannot publish', async (t) => {
  const db = knexFactory({ client: 'sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  t.after(() => db.destroy());
  await createSchema(db);

  const knexPath = require.resolve('../db/knex');
  require.cache[knexPath] = { id: knexPath, filename: knexPath, loaded: true, exports: db };
  t.after(() => { delete require.cache[knexPath]; });
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    if (req.get('x-local-test-admin') === '1') {
      req.user = { id: 8, is_admin: true };
      req.isAuthenticated = () => true;
    }
    next();
  });
  app.use('/api/imports', require('../routes/importsRouter'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));

  delete process.env.MOONDOG_AUTOMATION_TOKEN;
  delete process.env.MOONDOG_AUTOMATION_STAGE_ENABLED;
  delete process.env.MOONDOG_PROMOTER_ID;
  delete process.env.MOONDOG_AUTOMATION_PUBLISH_ENABLED;
  t.after(() => {
    delete process.env.MOONDOG_AUTOMATION_TOKEN;
    delete process.env.MOONDOG_AUTOMATION_STAGE_ENABLED;
    delete process.env.MOONDOG_PROMOTER_ID;
    delete process.env.MOONDOG_AUTOMATION_PUBLISH_ENABLED;
  });
  process.env.MOONDOG_PROMOTER_ID = '8';
  const token = 'Abcd_'.repeat(8);
  const url = `http://127.0.0.1:${server.address().port}/api/imports`;
  async function post(path, payload, auth = token, admin = false) {
    const reply = await fetch(url + path, {
      method: 'POST', credentials: 'omit', headers: {
        'content-type': 'application/json', authorization: `Bearer ${auth}`,
        ...(admin ? { 'x-local-test-admin': '1' } : {}),
      }, body: JSON.stringify(payload),
    });
    return { status: reply.status, body: await reply.json() };
  }
  const today = dayjs().tz('America/Denver');
  const issueDate = today.format('YYYY-MM-DD');
  const eventDay = today.add(1, 'day');
  const eventDate = eventDay.format('YYYY-MM-DD');
  const fixture = [
    `** ${eventDay.format('dddd, MMM D')}`,
    'Buffalo Lodge, Clean Event, 7 p.m.',
    'Buffalo Lodge, Corrected Event, 9 p.m.',
    'Buffalo Lodge, TBA, 10 p.m.',
    'Somewhere New, New Band, 8 p.m.',
    'Moondog Music Shop', 'Boilerplate that should not be stored',
  ].join('\n');
  const endpoint = '/automation/moondog/stage';
  const payload = { text: fixture, issue_date: issueDate, message_id: 'gmail:fixture', is_correction: true };

  await db('artists').insert({ id: 5, display_name: 'Buffalo Lodge', profile_type: 'venue', is_approved: true });
  await db('events').insert({
    id: 42, title: 'Corrected Event', source: 'moondog', is_approved: true,
    date: eventDate, start_time: '17:00:00', venue_name: 'Buffalo Lodge', venue_profile_id: 5,
  });
  assert.equal((await post(endpoint, payload)).status, 404);
  process.env.MOONDOG_AUTOMATION_TOKEN = token;
  assert.equal((await post(endpoint, payload, 'bad-token')).status, 401);
  assert.equal((await post(endpoint, { ...payload, mode: 'publish' })).status, 400);
  assert.equal((await post(endpoint, { ...payload, mode: 'stage' })).status, 403);
  assert.deepEqual(await post(endpoint, payload), {
    status: 200, body: {
      cleanCount: 1, correctionCount: 1, reviewCount: 3, unchangedCount: 0, publishedCount: 0, preview: true,
    },
  });
  assert.equal((await db('import_batches')).length, 0);

  process.env.MOONDOG_AUTOMATION_STAGE_ENABLED = 'true';
  const written = await post(endpoint, { ...payload, mode: 'stage' });
  assert.equal(written.status, 201);
  assert.equal(written.body.stagedCount, 4);
  assert.equal(written.body.publishedCount, 0);
  const [batch] = await db('import_batches');
  assert.equal(batch.source_message_id, payload.message_id);
  assert.equal(batch.raw_text.includes('Boilerplate'), false);
  assert.equal(JSON.parse(batch.automation_review_lines).find((row) => row.reason === 'possible_time_correction').existing_event_id, 42);
  assert.deepEqual((await db('import_events')).map(({ status }) => status), ['pending', 'pending', 'pending', 'pending']);

  assert.deepEqual(await post(endpoint, { ...payload, mode: 'stage' }), {
    status: 200, body: { batchId: batch.id, replay: true },
  });
  assert.equal((await db('import_batches')).length, 1);
  assert.equal((await db('import_events')).length, 4);
  assert.equal((await post(`/moondog/${batch.id}/promote`, {})).status, 401);
  const reviewPath = `/moondog/${batch.id}`;
  const privateResult = await fetch(url + reviewPath, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(privateResult.status, 401);
  const adminBatch = await (await fetch(url + reviewPath, { headers: { 'x-local-test-admin': '1' } })).json();
  assert.equal(adminBatch.automationReviewLines[0].existing_event_id, 42);
  const flagged = adminBatch.events.filter((event) => event.parse_warnings.some((w) => w.startsWith('automation_')));
  assert.equal(flagged.length, 3);
  const correction = flagged.find((event) => event.artist_display === 'Corrected Event');
  assert.ok(correction.readiness.blocking.includes('automation_edit_original_event'));
  assert.equal((await post(`/moondog/events/${correction.id}/accept`, {}, token, true)).status, 400);
  const bulk = await post(reviewPath + '/events/bulk', {
    action: 'accept_selected', eventIds: flagged.map((event) => event.id), allowWarnings: true,
  }, token, true);
  assert.equal(bulk.status, 200);
  assert.equal(bulk.body.updatedCount, 0);
  const clean = adminBatch.events.find((event) => event.artist_display === 'Clean Event');
  assert.equal((await post(`/moondog/events/${clean.id}/accept`, {}, token, true)).status, 200);
  const promoted = await post(reviewPath + '/promote', {}, token, true);
  assert.equal(promoted.status, 200);
  assert.equal(promoted.body.promoted_count, 1);
  assert.equal((await db('import_batches').first()).status, 'pending');
  assert.equal((await db('events').where({ title: 'Clean Event' }).first()).is_approved, 0);
  const publicEvents = await db('events').where({ is_approved: true }).select('id', 'start_time');
  assert.deepEqual(publicEvents, [{ id: 42, start_time: '17:00:00' }]);

  const autoPayload = {
    ...payload,
    text: [
      `** ${eventDay.format('dddd, MMM D')}`, 'Buffalo Lodge, Fresh Confirmed, 8 p.m.',
      'Buffalo Lodge, TBA, 11 p.m.', 'New Venue, Unverified, 9 p.m.',
    ].join('\n'),
    mode: 'publish_clean',
    message_id: 'gmail:auto',
    is_correction: false,
  };
  assert.equal((await post(endpoint, autoPayload)).status, 403);
  process.env.MOONDOG_AUTOMATION_PUBLISH_ENABLED = 'true';
  // An existing stage-only batch cannot be escalated by replaying its message ID.
  assert.equal((await post(endpoint, { ...payload, mode: 'publish_clean', is_correction: false })).body.publishedCount, 0);
  const automatic = await post(endpoint, autoPayload);
  assert.equal(automatic.status, 201);
  assert.equal(automatic.body.publishedCount, 1);
  const newPublic = await db('events').where({ title: 'Fresh Confirmed' }).first();
  assert.equal(newPublic.is_approved, 1);
  assert.equal(newPublic.venue_profile_id, 5);
  const audit = await db('import_events').where({ id: newPublic.source_import_event_id }).first();
  assert.ok(audit.automation_published_at);
  assert.equal(audit.promoted_event_id, newPublic.id);
  assert.equal((await db('import_events').where({ batch_id: automatic.body.batchId, status: 'pending' })).length, 2);
  assert.equal((await post(endpoint, autoPayload)).body.publishedCount, 0);
  // An explicit correction stays staged; it cannot create a second event or touch the original ID.
  const fix = await post(endpoint, { ...autoPayload, message_id: 'gmail:auto-correction', is_correction: true,
    text: autoPayload.text.replace('Fresh Confirmed, 8 p.m.', 'Fresh Confirmed, 8:05 p.m.') });
  assert.equal(fix.status, 201);
  assert.equal(fix.body.publishedCount, 0);
  const fixedBatch = await db('import_batches').where({ id: fix.body.batchId }).first();
  const review = JSON.parse(fixedBatch.automation_review_lines)[0];
  assert.equal(review.existing_event_id, newPublic.id);
  assert.equal(review.old_start_time, '20:00:00');
  assert.equal(review.start_time, '20:05:00');
  const held = await db('import_events').where({ batch_id: fixedBatch.id, artist_display: 'Fresh Confirmed' }).first();
  assert.equal(held.status, 'pending');
  assert.equal(held.promoted_event_id, null);
  assert.deepEqual(await db('events').where({ title: 'Fresh Confirmed' }).select('id', 'start_time'),
    [{ id: newPublic.id, start_time: '20:00:00' }]);
  const nextDay = eventDay.add(1, 'day');
  const legend = await post(endpoint, { ...autoPayload, message_id: 'gmail:legend', text: [
    `** ${eventDay.format('dddd, MMM D')}`, 'Buffalo Lodge, Legend Unmarked Show, 10 p.m.',
    '* Definitely happening', '*Buffalo Lodge, Legend Marked Show, 11 p.m.',
    `** ${nextDay.format('dddd, MMM D')}`, 'Buffalo Lodge, Following Normal Date, 7 p.m.',
  ].join('\n') });
  assert.equal(legend.status, 201);
  assert.equal(legend.body.publishedCount, 1);
  assert.equal((await db('events').where('title', 'like', 'Legend %')).length, 0);
  assert.equal((await db('events').where({ title: 'Following Normal Date' }).first()).is_approved, 1);
  assert.equal((await db('import_events').where({ batch_id: legend.body.batchId, status: 'pending' })).length, 2);


  const editorial = await post(endpoint, { ...autoPayload, message_id: 'gmail:editorial', text: [
    '[Moondog edition contains a publisher editorial warning]',
    `** ${eventDay.format('dddd, MMM D')}`, 'Buffalo Lodge, ???, 3 p.m.',
    `** ${nextDay.format('dddd, MMM D')}`, 'Buffalo Lodge, Ordinary Editorial Fixture, 4 p.m.',
  ].join('\n') });
  assert.equal(editorial.status, 201);
  assert.equal(editorial.body.publishedCount, 0);
  assert.equal((await db('import_events').where({ batch_id: editorial.body.batchId, status: 'pending' })).length, 2);
  assert.equal((await db('events').whereIn('title', ['???', 'Ordinary Editorial Fixture'])).length, 0);

  for (const daysAhead of [2, 3]) {
    const day = eventDay.add(daysAhead, 'day');
    const names = daysAhead === 2 ? ['First Slot Name', 'Second Slot Name'] : ['Second Slot Name', 'First Slot Name'];
    const sameSlot = names.map((title) => `Buffalo Lodge, ${title}, 7 p.m.`);
    const collisionPayload = { ...autoPayload, message_id: 'gmail:slot-' + daysAhead, text: [
      `** ${day.format('dddd, MMM D')}`, ...sameSlot, sameSlot[0],
      'Buffalo Lodge, Different Clock Slot, 9 p.m.',
    ].join('\n') };
    const preview = await post(endpoint, { ...collisionPayload, mode: 'preview' });
    assert.equal(preview.body.cleanCount, 1);
    assert.equal(preview.body.reviewCount, 2);
    const collision = await post(endpoint, collisionPayload);
    assert.equal(collision.status, 201);
    assert.equal(collision.body.publishedCount, 1);
    const pending = await db('import_events').where({ batch_id: collision.body.batchId, status: 'pending' });
    assert.deepEqual(pending.map((event) => event.artist_display).sort(), [...names].sort());
    assert.ok(pending.every((event) => event.parse_warnings.includes('automation_conflicting_titles_at_slot')));
    assert.equal((await db('events').where({ date: day.format('YYYY-MM-DD'), start_time: '19:00:00' })).length, 0);
  }

  const existingDay = eventDay.add(4, 'day');
  const existingDate = existingDay.format('YYYY-MM-DD');
  const existingSlot = {
    id: 100, title: 'Existing Canonical Slot', date: existingDate, start_time: '19:00:00',
    source: 'moondog', is_approved: true, venue_name: 'Buffalo Lodge', venue_profile_id: 5,
  };
  await db('events').insert(existingSlot);
  const canonicalPayload = { ...autoPayload, message_id: 'gmail:canonical-slot', text: [
    `** ${existingDay.format('dddd, MMM D')}`,
    'Buffalo Lodge, Alternative Unverified Title, 7 p.m.',
    'Buffalo Lodge, Existing Canonical Slot, 7 p.m.',
  ].join('\n') };
  const canonicalPreview = await post(endpoint, { ...canonicalPayload, mode: 'preview' });
  assert.equal(canonicalPreview.body.cleanCount, 0);
  assert.equal(canonicalPreview.body.unchangedCount, 1);
  assert.equal(canonicalPreview.body.reviewCount, 1);
  const canonical = await post(endpoint, canonicalPayload);
  assert.equal(canonical.status, 201);
  assert.equal(canonical.body.publishedCount, 0);
  const pendingAlias = await db('import_events').where({ batch_id: canonical.body.batchId }).select('artist_display', 'status');
  assert.deepEqual(pendingAlias, [{ artist_display: 'Alternative Unverified Title', status: 'pending' }]);
  assert.deepEqual(await db('events').where({ date: existingDate }).select('id', 'start_time', 'title'), [
    { id: 100, start_time: '19:00:00', title: 'Existing Canonical Slot' },
  ]);

});
