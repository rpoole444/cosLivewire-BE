exports.up = async function (knex) {
  await knex.schema.createTable('profile_claim_requests', (table) => {
    table.increments('id').primary();
    table.integer('profile_id').notNullable().references('id').inTable('artists').onDelete('CASCADE');
    table.integer('requested_by_user_id').notNullable().references('id').inTable('users').onDelete('CASCADE');
    table.integer('reviewed_by_user_id').references('id').inTable('users').onDelete('SET NULL');
    table.string('relationship', 160).notNullable();
    table.string('evidence_url', 1000);
    table.text('note');
    table.string('status', 24).notNullable().defaultTo('pending');
    table.text('admin_notes');
    table.timestamp('reviewed_at');
    table.timestamps(true, true);
    table.index(['profile_id', 'status']);
    table.index(['requested_by_user_id', 'status']);
    table.index(['status', 'created_at']);
  });
  await knex.raw("CREATE UNIQUE INDEX profile_claims_one_pending_per_user ON profile_claim_requests (profile_id, requested_by_user_id) WHERE status = 'pending'");
};

exports.down = async function (knex) {
  await knex.schema.dropTableIfExists('profile_claim_requests');
};
