exports.up = async (knex) => {
  await knex.schema.alterTable('import_batches', (table) => {
    table.boolean('automation_publish_clean').notNullable().defaultTo(false);
  });
  await knex.schema.alterTable('import_events', (table) => {
    table.timestamp('automation_published_at');
  });
};

exports.down = async (knex) => {
  await knex.schema.alterTable('import_events', (table) => {
    table.dropColumn('automation_published_at');
  });
  await knex.schema.alterTable('import_batches', (table) => {
    table.dropColumn('automation_publish_clean');
  });
};
