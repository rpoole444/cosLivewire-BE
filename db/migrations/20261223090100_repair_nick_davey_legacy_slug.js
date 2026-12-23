// Narrow repair for one known directory entry whose slug was saved as a URL.
// Keep artist ID, owner, events, media and every other field unchanged.
exports.up = async function repairNickDaveySlug(knex) {
  await knex.transaction(async (trx) => {
    // Serialize against inserts/edits so a competing slug cannot slip in
    // between our collision check and the update.
    await trx.raw('LOCK TABLE artists IN SHARE ROW EXCLUSIVE MODE');
    await trx.raw(`
      UPDATE artists AS target
      SET slug = 'nick-davey'
      WHERE target.id = 496
        AND target.display_name = 'Nick Davey'
        AND target.profile_type = 'artist'
        AND target.deleted_at IS NULL
        AND target.slug = 'https://www.nickdavey.com/'
        AND NOT EXISTS (
          SELECT 1
          FROM artists AS other
          WHERE other.id <> target.id
            AND lower(other.slug) = 'nick-davey'
        )
    `);
  });
};

// Forward-only data repair. Restoring the broken URL on rollback would
// reintroduce the 404 and could overwrite a later, legitimate correction.
// No schema change requires reversal.
exports.down = async function preserveRepairedSlug() {};
