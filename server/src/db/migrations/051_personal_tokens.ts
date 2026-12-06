import type { Knex } from 'knex';

/**
 * 051_personal_tokens — personal access tokens (obp_…, shared/src/personalTokens.ts): a user's token acting
 * as him on the whole panel API and /mcp, clamped by the token's rights. The secret is never stored: sha256
 * only (token_hash), as the account keys. pending_actions gets the token that filed a protected action
 * (personal_token_id, via 'personal'): its requests are its own, as a key's are.
 */
export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasTable('personal_tokens'))) {
    await knex.schema.createTable('personal_tokens', (t) => {
      t.increments('id').primary();
      t.integer('user_id').notNullable().references('id').inTable('users').onDelete('CASCADE');
      t.string('name', 100).notNullable();
      t.string('token_hash', 64).notNullable();
      t.string('prefix', 32).notNullable();
      // { mode: 'all' } | { mode: 'selected', caps: string[], platformAdmin: boolean }
      t.jsonb('rights').notNullable().defaultTo(JSON.stringify({ mode: 'all' }));
      t.boolean('read_only').notNullable().defaultTo(false);
      t.string('tenant_scope', 16).notNullable().defaultTo('all');
      t.jsonb('tenant_ids').notNullable().defaultTo('[]');
      t.jsonb('allowed_ips').notNullable().defaultTo('[]');
      t.timestamp('expires_at', { useTz: true }).nullable();
      t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      t.timestamp('last_used_at', { useTz: true }).nullable();
      t.string('last_used_ip', 64).nullable();
      t.timestamp('revoked_at', { useTz: true }).nullable();
      t.integer('revoked_by').nullable().references('id').inTable('users').onDelete('SET NULL');
      t.index(['user_id']);
    });
    await knex.raw(`ALTER TABLE personal_tokens ADD CONSTRAINT personal_tokens_scope_check CHECK (tenant_scope IN ('all', 'selected'))`);
  }

  if (!(await knex.schema.hasColumn('pending_actions', 'personal_token_id'))) {
    await knex.schema.alterTable('pending_actions', (t) => {
      t.integer('personal_token_id').nullable().references('id').inTable('personal_tokens').onDelete('CASCADE');
    });
    await knex.raw('ALTER TABLE pending_actions DROP CONSTRAINT IF EXISTS pending_actions_via_check');
    await knex.raw(`ALTER TABLE pending_actions ADD CONSTRAINT pending_actions_via_check CHECK (via IN ('panel', 'key', 'connector', 'personal'))`);
    await knex.raw('DROP INDEX IF EXISTS pending_actions_live_unique');
    await knex.raw(`CREATE UNIQUE INDEX pending_actions_live_unique ON pending_actions (requested_by, COALESCE(api_key_id, 0), COALESCE(personal_token_id, 0), params_hmac)
      WHERE status IN ('pending', 'approved')`);
    await knex.raw('CREATE INDEX pending_actions_ptoken_status ON pending_actions (personal_token_id, status)');
  }
}

export async function down(knex: Knex): Promise<void> {
  if (await knex.schema.hasColumn('pending_actions', 'personal_token_id')) {
    await knex.raw('DROP INDEX IF EXISTS pending_actions_ptoken_status');
    await knex.raw('DROP INDEX IF EXISTS pending_actions_live_unique');
    await knex('pending_actions').where({ via: 'personal' }).del();
    await knex.schema.alterTable('pending_actions', (t) => { t.dropColumn('personal_token_id'); });
    await knex.raw(`CREATE UNIQUE INDEX pending_actions_live_unique ON pending_actions (requested_by, COALESCE(api_key_id, 0), params_hmac)
      WHERE status IN ('pending', 'approved')`);
    await knex.raw('ALTER TABLE pending_actions DROP CONSTRAINT IF EXISTS pending_actions_via_check');
    await knex.raw(`ALTER TABLE pending_actions ADD CONSTRAINT pending_actions_via_check CHECK (via IN ('panel', 'key', 'connector'))`);
  }
  await knex.schema.dropTableIfExists('personal_tokens');
}
