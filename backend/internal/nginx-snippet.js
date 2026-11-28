import _ from "lodash";
import errs from "../lib/error.js";
import { createIncludeReader } from "../lib/nginx-includes.js";
import { checkSnippetPart, isValidSnippetName, normaliseSnippetList, PARTS } from "../lib/nginx-snippets.js";
import utils from "../lib/utils.js";
import nginxSnippetModel from "../models/nginx_snippet.js";
import proxyHostModel from "../models/proxy_host.js";
import internalAuditLog from "./audit-log.js";
import internalNginx from "./nginx.js";

const omissions = () => ["is_deleted"];

const PART_LABELS = { server: "Server part", location: "Location part" };

/**
 * @param   {String} name
 * @returns {Error}
 */
const nameTakenError = (name) => {
	const err = new errs.ValidationError(`A snippet named "${name}" exists already`);
	err.message_i18n = "snippets.name-taken";
	return err;
};

/**
 * The proxy hosts that use snippets, with the names they use. Read in code from the JSON columns, the same on
 * every database engine.
 *
 * @returns {Promise<Array<{id: Number, domain_names: String[], host: String[], locations: Array<{path, snippets}>}>>}
 */
const loadUsage = async () => {
	const rows = await proxyHostModel
		.query()
		.select("id", "domain_names", "snippets", "locations")
		.where("is_deleted", 0);
	const out = [];
	for (const row of rows) {
		const host = normaliseSnippetList(row.snippets);
		const locations = (Array.isArray(row.locations) ? row.locations : [])
			.map((loc) => ({ path: `${loc?.path || ""}`.trim(), snippets: normaliseSnippetList(loc?.snippets) }))
			.filter((loc) => loc.snippets.length);
		if (host.length || locations.length) {
			out.push({ id: row.id, domain_names: row.domain_names || [], host, locations });
		}
	}
	return out;
};

/**
 * @param   {Array}  usage  from loadUsage()
 * @param   {String} name
 * @returns {Array<{id: Number, domain_names: String[], on_host: boolean, locations: String[]}>}
 */
const hostsUsing = (usage, name) =>
	usage
		.filter((u) => u.host.includes(name) || u.locations.some((l) => l.snippets.includes(name)))
		.map((u) => ({
			id: u.id,
			domain_names: u.domain_names,
			on_host: u.host.includes(name),
			locations: u.locations.filter((l) => l.snippets.includes(name)).map((l) => l.path),
		}));

const withUsage = (row, usage) => {
	const hosts = hostsUsing(usage, row.name);
	return Object.assign({}, row, { used_by: hosts.length, hosts });
};

/**
 * A server part's locations must be `^~`, `=` or named ones, also in the files it includes (see
 * checkServerPartLocations() in lib/nginx-snippets.js).
 *
 * @param   {Object} data  name, server_config, location_config
 * @throws  {ValidationError}
 */
const assertSnippetValid = (data) => {
	if (typeof data.name !== "undefined" && !isValidSnippetName(data.name)) {
		const err = new errs.ValidationError(
			"The name must start with a lower case letter or digit and contain only a-z, 0-9, _ and - (at most 64)",
		);
		err.message_i18n = "snippets.invalid-name";
		throw err;
	}
	const includes = createIncludeReader();
	for (const part of PARTS) {
		const text = data[`${part}_config`];
		if (typeof text !== "string") {
			continue;
		}
		const problem = checkSnippetPart(text, part, includes);
		if (problem) {
			const err = new errs.ValidationError(`${PART_LABELS[part]}: ${problem.reason}.`);
			// the UI words it from the part and the code (too_long, unbalanced_braces, forbidden_directive,
			// location_modifier with the location line as detail)
			err.details = { kind: "snippet_part", part, code: problem.code, detail: problem.detail ?? problem.reason };
			throw err;
		}
	}
};

const internalNginxSnippet = {
	/**
	 * @param   {Access}  access
	 * @param   {String}  [searchQuery]
	 * @returns {Promise<Array>} the snippets with used_by (number of proxy hosts) and hosts
	 */
	getAll: async (access, searchQuery) => {
		await access.can("snippets:list");
		const query = nginxSnippetModel.query().where("is_deleted", 0).orderBy("name", "ASC");
		if (typeof searchQuery === "string" && searchQuery.length > 0) {
			query.where("name", "like", `%${searchQuery}%`);
		}
		const [rows, usage] = await Promise.all([query.then(utils.omitRows(omissions())), loadUsage()]);
		return rows.map((row) => withUsage(row, usage));
	},

	/**
	 * @param   {Access}  access
	 * @param   {Object}  data
	 * @param   {Number}  data.id
	 * @returns {Promise<Object>}
	 */
	get: async (access, data) => {
		await access.can("snippets:get", data.id);
		const row = await nginxSnippetModel
			.query()
			.where("is_deleted", 0)
			.andWhere("id", data.id)
			.first()
			.then(utils.omitRow(omissions()));
		if (!row?.id) {
			throw new errs.ItemNotFoundError(data.id);
		}
		return withUsage(row, await loadUsage());
	},

	/**
	 * Checks a snippet as a save would, without saving it: the same validation and `nginx -t` with the hosts
	 * that use it, see internalNginx.applySnippetChange()
	 *
	 * @param   {Access}  access
	 * @param   {Object}  data  the create payload, plus `id` when testing an edit
	 * @returns {Promise<{ok: boolean, nginx_err: String|null, nginx_details: Object|null, hosts: Array}>}
	 */
	test: async (access, data) => {
		await access.can("snippets:update", data.id || undefined);
		const current = data.id ? await internalNginxSnippet.get(access, { id: data.id }) : null;
		const snippet = {
			name: data.name ?? current?.name,
			server_config: data.server_config ?? current?.server_config ?? "",
			location_config: data.location_config ?? current?.location_config ?? "",
		};
		assertSnippetValid(snippet);
		try {
			const result = await internalNginx.applySnippetChange({ snippet, dryRun: true });
			return { ok: true, nginx_err: null, nginx_details: null, hosts: result.hosts };
		} catch (err) {
			if (err instanceof errs.NginxConfigError) {
				return { ok: false, nginx_err: err.message, nginx_details: err.details || null, hosts: [] };
			}
			throw err;
		}
	},

	/**
	 * @param   {Access}  access
	 * @param   {Object}  data
	 * @returns {Promise<Object>}
	 */
	create: async (access, data) => {
		await access.can("snippets:create", data);
		const input = {
			name: data.name,
			description: data.description || "",
			server_config: data.server_config || "",
			location_config: data.location_config || "",
			meta: data.meta || {},
		};
		assertSnippetValid(input);
		if (await nginxSnippetModel.query().where("is_deleted", 0).andWhere("name", input.name).first()) {
			throw nameTakenError(input.name);
		}
		let row = null;
		await internalNginx.applySnippetChange({
			snippet: input,
			// inside the nginx lock, so two saves of the same name can't both pass this check
			commit: async () => {
				const taken = await nginxSnippetModel
					.query()
					.where("is_deleted", 0)
					.andWhere("name", input.name)
					.first();
				if (taken) {
					throw nameTakenError(input.name);
				}
				row = await nginxSnippetModel
					.query()
					.insertAndFetch({ ...input, owner_user_id: access.token.getUserId(1) })
					.then(utils.omitRow(omissions()));
			},
			rollback: async () => {
				if (row) {
					await nginxSnippetModel.query().deleteById(row.id);
				}
			},
		});
		await internalAuditLog.add(access, {
			action: "created",
			object_type: "nginx-snippet",
			object_id: row.id,
			meta: _.omit(row, ["meta"]),
		});
		return withUsage(row, await loadUsage());
	},

	/**
	 * A snippet that hosts use can't be renamed (they name it): 409 with the hosts.
	 *
	 * @param   {Access}  access
	 * @param   {Object}  data
	 * @param   {Number}  data.id
	 * @returns {Promise<Object>}
	 */
	update: async (access, data) => {
		await access.can("snippets:update", data.id);
		const before = await internalNginxSnippet.get(access, { id: data.id });
		const patch = _.pick(data, ["name", "description", "server_config", "location_config", "meta"]);
		assertSnippetValid(patch);
		const renamed = typeof patch.name !== "undefined" && patch.name !== before.name;
		if (renamed && before.used_by > 0) {
			throw internalNginxSnippet.inUseError(before, "rename");
		}
		const snippet = {
			name: patch.name ?? before.name,
			server_config: patch.server_config ?? before.server_config,
			location_config: patch.location_config ?? before.location_config,
		};
		await internalNginx.applySnippetChange({
			snippet,
			previousName: renamed ? before.name : null,
			commit: async () => {
				if (renamed) {
					const taken = await nginxSnippetModel
						.query()
						.where("is_deleted", 0)
						.andWhere("name", patch.name)
						.andWhereNot("id", before.id)
						.first();
					if (taken) {
						throw nameTakenError(patch.name);
					}
					// a host may have started using it since it was read
					if (hostsUsing(await loadUsage(), before.name).length) {
						throw internalNginxSnippet.inUseError(before, "rename");
					}
				}
				await nginxSnippetModel.query().where("id", before.id).patch(patch);
			},
			rollback: async () => {
				await nginxSnippetModel
					.query()
					.where("id", before.id)
					.patch(_.pick(before, ["name", "description", "server_config", "location_config", "meta"]));
			},
		});
		const row = await internalNginxSnippet.get(access, { id: before.id });
		await internalAuditLog.add(access, {
			action: "updated",
			object_type: "nginx-snippet",
			object_id: row.id,
			meta: _.omit(row, ["meta", "hosts"]),
		});
		return row;
	},

	/**
	 * A snippet that hosts use can't be deleted: 409 with the hosts.
	 *
	 * @param   {Access}  access
	 * @param   {Object}  data
	 * @param   {Number}  data.id
	 * @returns {Promise<boolean>}
	 */
	delete: async (access, data) => {
		await access.can("snippets:delete", data.id);
		const row = await internalNginxSnippet.get(access, { id: data.id });
		if (row.used_by > 0) {
			throw internalNginxSnippet.inUseError(row, "delete");
		}
		await internalNginx.withLock(async () => {
			// a host may have started using it since it was read
			if (hostsUsing(await loadUsage(), row.name).length) {
				throw internalNginxSnippet.inUseError(row, "delete");
			}
			await nginxSnippetModel.query().where("id", row.id).patch({ is_deleted: 1 });
			// in the same locked step: a snippet of the same name created right after must keep its files
			internalNginx.removeSnippetFilesLocked(row.name);
		});
		await internalAuditLog.add(access, {
			action: "deleted",
			object_type: "nginx-snippet",
			object_id: row.id,
			meta: _.omit(row, ["meta", "hosts"]),
		});
		return true;
	},

	/**
	 * @param   {Object} row     snippet with hosts, see withUsage()
	 * @param   {String} action  delete or rename
	 * @returns {errs.ConflictError} details.kind "snippet_in_use" with the hosts that use it
	 */
	inUseError: (row, action) => {
		const err = new errs.ConflictError(
			`Snippet "${row.name}" is used by ${row.used_by} proxy host${row.used_by === 1 ? "" : "s"}: take it off ${row.used_by === 1 ? "that host" : "those hosts"} first`,
		);
		err.message_i18n = action === "rename" ? "snippets.in-use-rename" : "snippets.in-use";
		err.details = {
			kind: "snippet_in_use",
			name: row.name,
			hosts: (row.hosts || []).map((h) => ({ id: h.id, domain_names: h.domain_names })),
		};
		return err;
	},
};

export default internalNginxSnippet;
