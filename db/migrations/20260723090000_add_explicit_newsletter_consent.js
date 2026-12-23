// Existing accounts are deliberately NOT opted in by this migration.
exports.up = async function (knex) {
  await knex.schema.alterTable('users', (table) => {
    table.timestamp('newsletter_opt_in_at').nullable();
    table.string('newsletter_region', 64).nullable();
  });
};

exports.down = async function (knex) {
  await knex.schema.alterTable('users', (table) => {
    table.dropColumn('newsletter_opt_in_at');
    table.dropColumn('newsletter_region');
  });
};
