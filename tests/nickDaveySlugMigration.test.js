const assert = require('node:assert/strict');
const { PGlite } = require(process.env.PGLITE_MODULE || '@electric-sql/pglite');
const migration = require('../db/migrations/20261223090100_repair_nick_davey_legacy_slug');

(async () => {
  const db = await PGlite.create();
  const knex = {
    transaction: callback => db.transaction(tx => callback({ raw: sql => tx.query(sql) })),
  };
  const legacy = 'https://www.nickdavey.com/';
  const fixture = async ({ id = 496, display_name = 'Nick Davey', slug = legacy, profile_type = 'artist' } = {}) => {
    await db.exec('DELETE FROM events; DELETE FROM artists;');
    await db.query('INSERT INTO artists (id, display_name, slug, profile_type, owner) VALUES ($1,$2,$3,$4,17)',
      [id, display_name, slug, profile_type]);
    await db.query('INSERT INTO events (id, artist_profile_id) VALUES (42, $1)', [id]);
  };
  try {
    await db.exec(`
      CREATE TABLE artists (
        id INTEGER PRIMARY KEY, display_name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE,
        profile_type TEXT NOT NULL, owner INTEGER NOT NULL, deleted_at TIMESTAMP
      );
      CREATE TABLE events (id INTEGER PRIMARY KEY, artist_profile_id INTEGER REFERENCES artists(id));
    `);

    await fixture();
    await migration.up(knex);
    const actual = (await db.query('SELECT * FROM artists')).rows[0];
    assert.equal(actual.slug, 'nick-davey');
    assert.equal(actual.id, 496);
    assert.equal(actual.owner, 17);
    assert.equal(actual.display_name, 'Nick Davey');
    assert.equal((await db.query('SELECT * FROM events')).rows[0].artist_profile_id, 496);
    await migration.up(knex);
    await migration.down(knex);
    assert.equal((await db.query('SELECT slug FROM artists')).rows[0].slug, 'nick-davey');

    for (const collision of ['nick-davey', 'Nick-Davey']) {
      await fixture();
      await db.query("INSERT INTO artists VALUES (497, 'Other', $1, 'artist', 18, CURRENT_TIMESTAMP)", [collision]);
      await migration.up(knex);
      assert.equal((await db.query('SELECT slug FROM artists WHERE id = 496')).rows[0].slug, legacy);
    }
    for (const mismatch of [
      { id: 895 }, { display_name: 'Another Artist' }, { profile_type: 'venue' }, { slug: 'already-valid' },
    ]) {
      await fixture(mismatch);
      await migration.up(knex);
      const row = (await db.query('SELECT slug FROM artists')).rows[0];
      assert.equal(row.slug, mismatch.slug || legacy);
    }
    await fixture();
    await db.exec('UPDATE artists SET deleted_at = CURRENT_TIMESTAMP WHERE id = 496');
    await migration.up(knex);
    assert.equal((await db.query('SELECT slug FROM artists')).rows[0].slug, legacy);
    await db.exec('DELETE FROM events; DELETE FROM artists');
    await migration.up(knex);
    assert.equal((await db.query('SELECT * FROM artists')).rows.length, 0);
    console.log('Nick Davey slug repair passed against isolated PostgreSQL-compatible PGlite, including collisions and stable ID.');
  } finally {
    await db.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
