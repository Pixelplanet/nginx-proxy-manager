import { migrate as logger } from "../logger.js";

const migrateName = "nginx_snippets";

/**
 * Migrate
 *
 * Named nginx config snippets (admin-managed, see lib/nginx-snippets.js) and the list of snippets a proxy host
 * uses. A custom location's snippets are part of its entry in proxy_host.locations (JSON), like its other
 * fields, so the host's own list is a JSON column as well: no join table that only half of the uses could go in.
 * Names are unique among snippets that aren't deleted; that is checked in code (no partial unique index on every
 * database engine).
 *
 * @param   {Object} knex
 * @returns {Promise}
 */
const up = (knex) => {
	logger.info(`[${migrateName}] Migrating Up...`);

	return knex.schema
		.createTable("nginx_snippet", (table) => {
			table.increments().primary();
			table.dateTime("created_on").notNull();
			table.dateTime("modified_on").notNull();
			table.integer("owner_user_id").notNull().unsigned();
			table.integer("is_deleted").notNull().unsigned().defaultTo(0);
			table.string("name", 64).notNull();
			table.string("description", 255).notNull().defaultTo("");
			// MEDIUMTEXT on MySQL/MariaDB (TEXT holds only 65535 bytes there), text on SQLite and Postgres;
			// a part is at most 64 KiB of UTF-8, see lib/nginx-snippets.js
			table.text("server_config", "mediumtext").notNull();
			table.text("location_config", "mediumtext").notNull();
			table.json("meta").notNull();
			table.index("name");
		})
		.then(() => {
			logger.info(`[${migrateName}] nginx_snippet Table created`);
			return knex.schema.alterTable("proxy_host", (table) => {
				table.json("snippets").nullable();
			});
		})
		.then(() => {
			logger.info(`[${migrateName}] proxy_host Table altered`);
		});
};

/**
 * Undo Migrate
 *
 * @param   {Object} knex
 * @returns {Promise}
 */
const down = (knex) => {
	logger.info(`[${migrateName}] Migrating Down...`);

	return knex.schema
		.alterTable("proxy_host", (table) => {
			table.dropColumn("snippets");
		})
		.then(() => knex.schema.dropTableIfExists("nginx_snippet"))
		.then(() => {
			logger.info(`[${migrateName}] nginx_snippet Table dropped, proxy_host Table altered`);
		});
};

export { up, down };
