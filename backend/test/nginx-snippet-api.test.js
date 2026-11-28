// Named nginx snippets with the real internal modules and an SQLite database: the migration, create / update /
// delete with the nginx check and its rollback, the include lines in rendered host configs, and the admin-only
// rules for snippets on hosts and custom locations. The managed files live in a temporary directory (fs calls
// for /data/nginx/ are redirected there); `nginx -t` is replaced by a stand-in that fails for a file containing
// BROKEN, at its line, like nginx reports it.
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { access, db, load, ts, userAccess } from "./support/backend.js";

const errs = await load("lib/error.js");
const internalNginx = await load("internal/nginx.js");
const internalSnippet = await load("internal/nginx-snippet.js");
const internalProxyHost = await load("internal/proxy-host.js");
const internalAuditLog = await load("internal/audit-log.js");
const proxyHostModel = await load("models/proxy_host.js");

const migrations = new URL("../migrations", import.meta.url).pathname;
const root = fs.mkdtempSync(join(tmpdir(), "npm-snippets-"));
const real = {};
const FS_METHODS = [
	"readFileSync",
	"writeFileSync",
	"existsSync",
	"renameSync",
	"rmSync",
	"unlinkSync",
	"readdirSync",
	"mkdirSync",
	// the include reader (lib/nginx-includes.js) reads the snippet files the advanced configs include
	"statSync",
	"openSync",
];
const redirect = (path) => (typeof path === "string" && path.startsWith("/data/nginx") ? join(root, path) : path);
const file = (path) => (real.existsSync(join(root, path)) ? real.readFileSync(join(root, path), "utf8") : null);

let tests = 0;
let reloads = 0;
let audits = [];

// nginx -t: the first managed file with BROKEN in it fails, at that line
const fakeNginxTest = async () => {
	tests++;
	for (const dir of ["snippets", "proxy_host"]) {
		const abs = join(root, "data/nginx", dir);
		for (const name of real.existsSync(abs) ? real.readdirSync(abs).sort() : []) {
			if (!name.endsWith(".conf")) {
				continue;
			}
			const lines = real.readFileSync(join(abs, name), "utf8").split("\n");
			const at = lines.findIndex((l) => l.includes("BROKEN"));
			if (at !== -1) {
				const where = `/data/nginx/${dir}/${name}:${at + 1}`;
				throw new Error(
					`nginx: [emerg] unknown directive "BROKEN" in ${where}\nnginx: configuration file /etc/nginx/nginx.conf test failed`,
				);
			}
		}
	}
};

before(() => {
	for (const dir of ["proxy_host", "snippets"]) {
		fs.mkdirSync(join(root, "data/nginx", dir), { recursive: true });
	}
	for (const method of FS_METHODS) {
		real[method] = fs[method];
		fs[method] =
			method === "renameSync"
				? (from, to) => real.renameSync(redirect(from), redirect(to))
				: (path, ...args) => real[method](redirect(path), ...args);
	}
	real.test = internalNginx.test;
	real.reloadWaiter = internalNginx.reloadWaiter;
	real.audit = internalAuditLog.add;
	internalNginx.test = fakeNginxTest;
	internalNginx.reloadWaiter = {
		reloadAndWait: async () => {
			reloads++;
			return { confirmed: true, waitedMs: 1 };
		},
	};
	internalAuditLog.add = async (_access, data) => {
		audits.push(data);
	};
});

after(async () => {
	for (const method of FS_METHODS) {
		fs[method] = real[method];
	}
	internalNginx.test = real.test;
	internalNginx.reloadWaiter = real.reloadWaiter;
	internalAuditLog.add = real.audit;
	await db.destroy();
	fs.rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
	tests = 0;
	reloads = 0;
	audits = [];
});

const SERVER =
	"location /internal/authelia/authz {\n  internal;\n  proxy_pass http://127.0.0.1:9091/api/authz/auth-request;\n}";
const LOCATION = "auth_request /internal/authelia/authz;\nproxy_set_header Remote-User $user;";

let nextHostId = 100;
const insertHost = async (fields = {}) => {
	const id = nextHostId++;
	const row = {
		id,
		owner_user_id: 1,
		domain_names: JSON.stringify([`h${id}.example.com`]),
		forward_scheme: "http",
		forward_host: "127.0.0.1",
		forward_port: 8080,
		access_list_id: 0,
		certificate_id: 0,
		advanced_config: "",
		locations: "[]",
		snippets: "[]",
		meta: "{}",
		enabled: 1,
		caching_enabled: 0,
		...ts,
		...fields,
	};
	for (const key of ["locations", "snippets"]) {
		if (typeof row[key] !== "string") {
			row[key] = JSON.stringify(row[key]);
		}
	}
	await db("proxy_host").insert(row);
	return id;
};
const loc = (path, extra = {}) => ({
	path,
	forward_scheme: "http",
	forward_host: "127.0.0.1",
	forward_port: 8081,
	forward_path: "",
	advanced_config: "",
	...extra,
});
const hostRow = (id) => internalNginx.loadHostRow("proxy_host", id);
const writeHostConfig = async (id) => internalNginx.generateConfig("proxy_host", await hostRow(id));

/** An admin access object that may not use snippets, as a role without the snippets:* permission */
const denying = {
	...access,
	can: async (permission) => {
		if (`${permission}`.startsWith("snippets:")) {
			throw new errs.PermissionError("Permission Denied");
		}
		return { permission_visibility: "all" };
	},
	isAdmin: () => false,
};

describe("migration 20261128120000_nginx_snippets", () => {
	it("migrates down and up again", async () => {
		await db.migrate.down({
			directory: migrations,
			loadExtensions: [".js"],
			name: "20261128120000_nginx_snippets.js",
		});
		assert.equal(await db.schema.hasTable("nginx_snippet"), false);
		assert.equal(await db.schema.hasColumn("proxy_host", "snippets"), false);
		await db.migrate.up({
			directory: migrations,
			loadExtensions: [".js"],
			name: "20261128120000_nginx_snippets.js",
		});
		assert.equal(await db.schema.hasTable("nginx_snippet"), true);
		assert.equal(await db.schema.hasColumn("proxy_host", "snippets"), true);
	});

	it("reads hosts saved before snippets existed with an empty list", async () => {
		const id = await insertHost({ snippets: null });
		const row = await hostRow(id);
		assert.deepEqual(row.snippets, []);
	});
});

describe("permissions", () => {
	it("are admin only", async () => {
		for (const action of ["list", "get", "create", "update", "delete"]) {
			const rule = JSON.parse(
				fs.readFileSync(new URL(`../lib/access/snippets-${action}.json`, import.meta.url), "utf8"),
			);
			assert.deepEqual(rule, { anyOf: [{ $ref: "roles#/definitions/admin" }] }, action);
		}
	});

	it("refuses every action without the permission, before anything is read or written", async () => {
		await assert.rejects(internalSnippet.getAll(denying), errs.PermissionError);
		await assert.rejects(internalSnippet.get(denying, { id: 1 }), errs.PermissionError);
		await assert.rejects(
			internalSnippet.create(denying, { name: "nope", server_config: "", location_config: "" }),
			errs.PermissionError,
		);
		await assert.rejects(internalSnippet.update(denying, { id: 1, location_config: "x;" }), errs.PermissionError);
		await assert.rejects(internalSnippet.delete(denying, { id: 1 }), errs.PermissionError);
		await assert.rejects(internalSnippet.test(denying, { name: "nope" }), errs.PermissionError);
		assert.equal(tests, 0);
		assert.equal(file("/data/nginx/snippets/nope.server.conf"), null);
	});
});

describe("create, update, delete", () => {
	it("creates a snippet after nginx accepted it in the test host, writes its files and an audit entry", async () => {
		const row = await internalSnippet.create(access, {
			name: "authelia",
			description: "SSO",
			server_config: SERVER,
			location_config: LOCATION,
		});
		assert.equal(row.name, "authelia");
		assert.equal(row.used_by, 0);
		assert.ok(tests >= 1);
		assert.equal(reloads, 1);
		assert.equal(file("/data/nginx/snippets/authelia.server.conf"), SERVER);
		assert.equal(file("/data/nginx/snippets/authelia.location.conf"), LOCATION);
		// the test host is gone again
		assert.equal(file("/data/nginx/proxy_host/npm-dry-run.conf"), null);
		assert.equal(audits[0].action, "created");
		assert.equal(audits[0].object_type, "nginx-snippet");
	});

	it("refuses invalid names, taken names, unbalanced braces and forbidden directives", async () => {
		await assert.rejects(internalSnippet.create(access, { name: "Bad Name" }), errs.ValidationError);
		await assert.rejects(internalSnippet.create(access, { name: "authelia" }), /exists already/);
		await assert.rejects(internalSnippet.create(access, { name: "open", location_config: "if ($x) {" }), /braces/);
		await assert.rejects(
			internalSnippet.create(access, { name: "evil", server_config: "include /data/nginx/proxy_host/1.conf;" }),
			/include of/,
		);
		assert.equal(tests, 0);
	});

	it("refuses a snippet nginx rejects: nothing is saved, no file is left", async () => {
		const err = await internalSnippet
			.create(access, { name: "broken", server_config: "", location_config: "proxy_set_header A 1;\nBROKEN;" })
			.then(
				() => null,
				(e) => e,
			);
		assert.ok(err instanceof errs.NginxConfigError, err?.message);
		assert.equal(err.details.context, "snippet");
		assert.equal(err.details.area, "snippet_location");
		assert.equal(err.details.relative_line, 2);
		assert.match(err.message, /Snippet "broken" location part: .*line 2/);
		assert.equal(await db("nginx_snippet").where("name", "broken").first(), undefined);
		assert.equal(file("/data/nginx/snippets/broken.location.conf"), null);
		assert.equal(file("/data/nginx/proxy_host/npm-dry-run.conf"), null);
		assert.equal(reloads, 0);
	});

	it("tests a snippet without saving it", async () => {
		const ok = await internalSnippet.test(access, { name: "trial", location_config: "proxy_set_header A 1;" });
		assert.deepEqual(ok, { ok: true, nginx_err: null, nginx_details: null, hosts: [] });
		const bad = await internalSnippet.test(access, { name: "trial", server_config: "BROKEN;" });
		assert.equal(bad.ok, false);
		assert.equal(bad.nginx_details.area, "snippet_server");
		assert.equal(file("/data/nginx/snippets/trial.server.conf"), null);
		assert.equal(await db("nginx_snippet").where("name", "trial").first(), undefined);
		assert.equal(reloads, 0);
	});

	it("regenerates the hosts that use a snippet on update, and puts everything back when nginx rejects it", async () => {
		const snippet = await db("nginx_snippet").where("name", "authelia").first();
		const id = await insertHost({ snippets: ["authelia"] });
		const other = await insertHost({ snippets: [] });
		await writeHostConfig(id);
		await writeHostConfig(other);
		const before = file(`/data/nginx/proxy_host/${id}.conf`);
		const otherBefore = file(`/data/nginx/proxy_host/${other}.conf`);

		const err = await internalSnippet
			.update(access, { id: snippet.id, location_config: `${LOCATION}\nBROKEN;` })
			.then(
				() => null,
				(e) => e,
			);
		assert.ok(err instanceof errs.NginxConfigError, err?.message);
		assert.equal(err.details.area, "snippet_location");
		assert.equal(file("/data/nginx/snippets/authelia.location.conf"), LOCATION);
		assert.equal((await db("nginx_snippet").where("id", snippet.id).first()).location_config, LOCATION);
		assert.equal(file(`/data/nginx/proxy_host/${id}.conf`), before);

		const updated = await internalSnippet.update(access, {
			id: snippet.id,
			location_config: `${LOCATION}\nproxy_set_header X-Extra 1;`,
		});
		assert.equal(updated.used_by, 1);
		assert.deepEqual(updated.hosts, [{ id, domain_names: [`h${id}.example.com`], on_host: true, locations: [] }]);
		assert.match(file("/data/nginx/snippets/authelia.location.conf"), /X-Extra/);
		assert.equal(reloads, 1);
		// only the hosts that use it are rewritten
		assert.equal(file(`/data/nginx/proxy_host/${other}.conf`), otherBefore);
		const meta = (await hostRow(id)).meta;
		assert.deepEqual(meta.nginx_snippets, { applied: ["authelia"], missing: [], unplaced: [] });
	});

	it("refuses to delete or rename a snippet that hosts use (409 with the hosts)", async () => {
		const snippet = await db("nginx_snippet").where("name", "authelia").first();
		const err = await internalSnippet.delete(access, { id: snippet.id }).then(
			() => null,
			(e) => e,
		);
		assert.ok(err instanceof errs.ConflictError);
		assert.equal(err.status, 409);
		assert.equal(err.details.kind, "snippet_in_use");
		assert.ok(err.details.hosts.length >= 1);
		await assert.rejects(internalSnippet.update(access, { id: snippet.id, name: "renamed" }), errs.ConflictError);
		assert.ok(await db("nginx_snippet").where("id", snippet.id).andWhere("is_deleted", 0).first());
	});

	it("renames and deletes a snippet no host uses, with its files", async () => {
		const row = await internalSnippet.create(access, { name: "temp", server_config: "client_max_body_size 1m;" });
		const renamed = await internalSnippet.update(access, { id: row.id, name: "temp2" });
		assert.equal(renamed.name, "temp2");
		assert.equal(file("/data/nginx/snippets/temp.server.conf"), null);
		assert.equal(file("/data/nginx/snippets/temp2.server.conf"), "client_max_body_size 1m;");
		assert.equal(await internalSnippet.delete(access, { id: row.id }), true);
		assert.equal(file("/data/nginx/snippets/temp2.server.conf"), null);
		await assert.rejects(internalSnippet.get(access, { id: row.id }), errs.ItemNotFoundError);
		assert.equal(audits.at(-1).action, "deleted");
	});

	it("rewrites the snippet files from the database", async () => {
		fs.writeFileSync("/data/nginx/snippets/authelia.server.conf", "tampered;");
		fs.writeFileSync("/data/nginx/snippets/stale.server.conf", "old;");
		assert.equal(await internalNginx.syncSnippetFiles(), true);
		assert.equal(file("/data/nginx/snippets/authelia.server.conf"), SERVER);
		assert.equal(file("/data/nginx/snippets/stale.server.conf"), null);
		assert.equal(await internalNginx.syncSnippetFiles(), false);
	});
});

describe("rendered host configs", () => {
	const statementsIn = (text, open) => {
		// the lines of the block that starts with `open` (up to its closing brace at the same indent)
		const start = text.indexOf(open);
		assert.notEqual(start, -1, `${open} not in:\n${text}`);
		const indent = text.slice(text.lastIndexOf("\n", start) + 1, start);
		const end = text.indexOf(`\n${indent}}`, start);
		return text.slice(start, end);
	};
	const serverInclude = "include /data/nginx/snippets/authelia.server.conf;";
	const locationInclude = "include /data/nginx/snippets/authelia.location.conf;";

	it("includes the server part at server level and the location part in location / and the asset location", async () => {
		const id = await insertHost({ snippets: ["authelia"], caching_enabled: 1 });
		const text = await writeHostConfig(id);
		assert.equal(text.split(serverInclude).length - 1, 1);
		const main = statementsIn(text, "location / {");
		assert.ok(main.includes(locationInclude), main);
		assert.ok(main.indexOf(locationInclude) < main.indexOf("include conf.d/include/proxy.conf;"));
		const assets = statementsIn(text, "location ~* ^.*\\.(css|js");
		assert.ok(assets.includes(locationInclude), assets);
		assert.ok(!text.includes("include conf.d/include/assets.conf;"));
	});

	it("keeps the plain asset include and adds nothing without snippets", async () => {
		const id = await insertHost({ caching_enabled: 1 });
		const text = await writeHostConfig(id);
		assert.ok(text.includes("include conf.d/include/assets.conf;"));
		assert.ok(!text.includes("/data/nginx/snippets/"));
		assert.ok(!text.includes("npm-snippets-begin"));
	});

	it("includes a location's snippet in that location and in its cached asset copy", async () => {
		const id = await insertHost({
			caching_enabled: 1,
			locations: [loc("/admin", { snippets: ["authelia"] }), loc("/public")],
		});
		const text = await writeHostConfig(id);
		assert.equal(text.split(serverInclude).length - 1, 1);
		const admin = statementsIn(text, "location /admin {");
		// the location itself; its nested asset location inherits the include's settings and repeats only its
		// rewrite-phase statements (the snippet has none)
		assert.equal(admin.split(locationInclude).length - 1, 1, admin);
		const nested = statementsIn(admin, "location ~* ");
		assert.ok(!nested.includes("proxy_set_header Host"), "the asset copy inherits with a top-level include");
		const pub = statementsIn(text, "location /public {");
		assert.ok(!pub.includes("snippets"), pub);
		const main = statementsIn(text, "location / {");
		assert.ok(!main.includes(locationInclude));
	});

	it("puts the host's location part into a custom location at /", async () => {
		const id = await insertHost({ snippets: ["authelia"], locations: [loc("/")] });
		const text = await writeHostConfig(id);
		const root = statementsIn(text, "location / {");
		assert.ok(root.includes(locationInclude), root);
		assert.equal(text.split(locationInclude).length - 1, 1);
	});

	it("skips unknown snippets and records them in the host's status", async () => {
		const id = await insertHost({ snippets: ["ghost", "authelia"] });
		const text = await writeHostConfig(id);
		assert.ok(!text.includes("ghost"));
		assert.ok(text.includes(locationInclude));
		const meta = await internalNginx.configure(proxyHostModel, "proxy_host", await hostRow(id), { reload: false });
		assert.deepEqual(meta.nginx_snippets, { applied: ["authelia"], missing: ["ghost"], unplaced: [] });
	});
});

describe("snippets on hosts are admin only", () => {
	let configures = 0;
	before(() => {
		real.configure = internalNginx.configure;
		internalNginx.configure = async () => {
			configures++;
			return { nginx_online: true };
		};
	});
	after(() => {
		internalNginx.configure = real.configure;
	});

	const payload = (extra = {}) => ({
		domain_names: [`new${nextHostId++}.example.com`],
		forward_scheme: "http",
		forward_host: "127.0.0.1",
		forward_port: 80,
		...extra,
	});

	it("lets admins put existing snippets on hosts and locations, normalised", async () => {
		const row = await internalProxyHost.create(
			access,
			payload({ snippets: ["authelia", "authelia"], locations: [loc("/a", { snippets: ["authelia"] })] }),
		);
		const saved = await hostRow(row.id);
		assert.deepEqual(saved.snippets, ["authelia"]);
		assert.deepEqual(saved.locations[0].snippets, ["authelia"]);
	});

	it("refuses unknown snippet names", async () => {
		await assert.rejects(
			internalProxyHost.create(access, payload({ snippets: ["ghost"] })),
			/Unknown snippet: ghost/,
		);
		await assert.rejects(
			internalProxyHost.create(access, payload({ locations: [loc("/a", { snippets: ["ghost"] })] })),
			errs.ValidationError,
		);
	});

	it("refuses snippets from users who aren't admins on create", async () => {
		const user = userAccess();
		await assert.rejects(internalProxyHost.create(user, payload({ snippets: ["authelia"] })), errs.PermissionError);
		await assert.rejects(
			internalProxyHost.create(user, payload({ locations: [loc("/a", { snippets: ["authelia"] })] })),
			errs.PermissionError,
		);
		// an empty list is fine
		await internalProxyHost.create(user, payload({ snippets: [] }));
	});

	it("lets users who aren't admins save a host with snippets but not change them", async () => {
		const user = userAccess();
		const id = await insertHost({ snippets: ["authelia"], locations: [loc("/admin", { snippets: ["authelia"] })] });
		// omitted: kept
		await internalProxyHost.update(user, { id, forward_port: 8090, locations: [loc("/admin")] });
		let saved = await hostRow(id);
		assert.deepEqual(saved.snippets, ["authelia"]);
		assert.deepEqual(saved.locations[0].snippets, ["authelia"]);
		assert.equal(saved.forward_port, 8090);
		// sent back unchanged, also on a renamed location
		await internalProxyHost.update(user, {
			id,
			snippets: ["authelia"],
			locations: [loc("/admin2", { snippets: ["authelia"] })],
		});
		saved = await hostRow(id);
		assert.equal(saved.locations[0].path, "/admin2");
		assert.deepEqual(saved.locations[0].snippets, ["authelia"]);

		for (const change of [
			{ snippets: [] },
			{ snippets: ["authelia", "other"] },
			{ locations: [loc("/admin2", { snippets: [] })] },
			{ locations: [loc("/admin2", { snippets: ["authelia"] }), loc("/copy", { snippets: ["authelia"] })] },
			{ locations: [loc("/admin2", { snippets: ["authelia"] }), loc("/new", { snippets: ["headers"] })] },
		]) {
			await assert.rejects(
				internalProxyHost.update(user, { id, ...change }),
				errs.PermissionError,
				JSON.stringify(change),
			);
		}
		saved = await hostRow(id);
		assert.deepEqual(saved.snippets, ["authelia"]);
		assert.deepEqual(saved.locations[0].snippets, ["authelia"]);
	});

	it("applies the same rules to a config test", async () => {
		const internalHostTest = await load("internal/host-test.js");
		await assert.rejects(
			internalHostTest.test(userAccess(), "proxy_host", payload({ snippets: ["authelia"] })),
			errs.PermissionError,
		);
		await assert.rejects(
			internalHostTest.test(access, "proxy_host", payload({ snippets: ["nope"] })),
			/Unknown snippet/,
		);
		assert.ok(configures >= 0);
	});
});
