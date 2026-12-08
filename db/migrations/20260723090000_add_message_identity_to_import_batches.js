exports.up = (knex) => knex.schema.alterTable('import_batches', (table) => {
  table.string('source_message_id', 128);
  table.date('source_issue_date');
  table.jsonb('automation_review_lines');
  table.unique(['source', 'source_message_id'], { indexName: 'import_batches_source_message_unique' });
});

exports.down = (knex) => knex.schema.alterTable('import_batches', (table) => {
  table.dropUnique(['source', 'source_message_id'], 'import_batches_source_message_unique');
  table.dropColumn('source_message_id');
  table.dropColumn('source_issue_date');
  table.dropColumn('automation_review_lines');
});
