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
import _ from "lodash";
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
	"location ^~ /internal/authelia/authz {\n  internal;\n  proxy_pass http://127.0.0.1:9091/api/authz/auth-request;\n}";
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

	it("refuses server part locations a regex location could catch (400 with the location line), before nginx", async () => {
		const plain = "location /internal/sso {\n  internal;\n  proxy_pass http://127.0.0.1:9091;\n}";
		const failure = (promise) =>
			promise.then(
				() => null,
				(e) => e,
			);
		const created = await failure(internalSnippet.create(access, { name: "plain", server_config: plain }));
		assert.ok(created instanceof errs.ValidationError, created?.message);
		assert.equal(created.status, 400);
		assert.equal(created.public, true);
		assert.deepEqual(created.details, {
			kind: "snippet_part",
			part: "server",
			code: "location_modifier",
			detail: "location /internal/sso",
		});
		assert.match(created.message, /^Server part: location \/internal\/sso: .*\^~ or =/);
		for (const text of ["location ~ ^/internal/ { internal; }", "location ^~ /a { }\nlocation /b { }"]) {
			const err = await failure(internalSnippet.create(access, { name: "plain", server_config: text }));
			assert.equal(err?.details?.code, "location_modifier", text);
		}
		// also in a file it includes
		fs.mkdirSync("/data/nginx/custom", { recursive: true });
		fs.writeFileSync("/data/nginx/custom/sso-locs.conf", "location /internal/inc { internal; }\n");
		const included = await failure(
			internalSnippet.create(access, {
				name: "plain",
				server_config: "include /data/nginx/custom/sso-locs.conf;",
			}),
		);
		assert.equal(included?.details?.detail, "location /internal/inc");
		// the test endpoint and an update are refused the same way
		const tested = await failure(internalSnippet.test(access, { name: "plain", server_config: plain }));
		assert.equal(tested?.details?.code, "location_modifier");
		const authelia = await db("nginx_snippet").where("name", "authelia").first();
		const updated = await failure(internalSnippet.update(access, { id: authelia.id, server_config: plain }));
		assert.equal(updated?.details?.code, "location_modifier");
		assert.equal((await db("nginx_snippet").where("id", authelia.id).first()).server_config, SERVER);
		assert.equal(await db("nginx_snippet").where("name", "plain").first(), undefined);
		assert.equal(file("/data/nginx/snippets/plain.server.conf"), null);
		assert.equal(tests, 0);
		// ^~, = and named locations, and a plain location in the location part, are fine
		for (const [name, server_config] of [
			["caret", "location ^~ /internal/caret { internal; return 204; }"],
			["exact", "location = /internal/exact { internal; return 204; }"],
			["named", "location @named_signin { return 302 /x; }"],
		]) {
			const row = await internalSnippet.create(access, { name, server_config });
			assert.equal(row.name, name);
			await internalSnippet.delete(access, { id: row.id });
		}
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
		assert.deepEqual(meta.nginx_snippets, {
			applied: ["authelia"],
			missing: [],
			unplaced: [],
			refused: [],
			blocked: [],
			shadowed: [],
		});
	});

	it("refuses a location part that can't cover a host that uses the snippet", async () => {
		const row = await internalSnippet.create(access, { name: "srv", server_config: "client_max_body_size 2m;" });
		// saved before such hosts were refused: its own location / in the advanced config
		const id = await insertHost({ snippets: ["srv"], advanced_config: "location / {\n  return 204;\n}" });
		await writeHostConfig(id);
		const before = file(`/data/nginx/proxy_host/${id}.conf`);
		reloads = 0;
		const err = await internalSnippet.update(access, { id: row.id, location_config: "proxy_set_header A 1;" }).then(
			() => null,
			(e) => e,
		);
		assert.ok(err instanceof errs.ValidationError, err?.message);
		assert.equal(err.message_i18n, "snippets.unplaced-hosts");
		assert.equal(err.details.kind, "snippet_unplaced");
		assert.deepEqual(
			err.details.hosts.map((h) => h.id),
			[id],
		);
		assert.equal(file("/data/nginx/snippets/srv.location.conf"), "");
		assert.equal((await db("nginx_snippet").where("id", row.id).first()).location_config, "");
		assert.equal(file(`/data/nginx/proxy_host/${id}.conf`), before);
		assert.equal(reloads, 0);
		// the same for a test
		await assert.rejects(
			internalSnippet.test(access, { id: row.id, location_config: "proxy_set_header A 1;" }),
			/can't cover/,
		);
		await db("proxy_host").where("id", id).update({ is_deleted: 1 });
	});

	it("words a part that can't be saved by its part and code", async () => {
		const err = await internalSnippet.create(access, { name: "open", server_config: "if ($x) {" }).then(
			() => null,
			(e) => e,
		);
		assert.ok(err instanceof errs.ValidationError);
		assert.deepEqual(_.pick(err.details, ["kind", "part", "code"]), {
			kind: "snippet_part",
			part: "server",
			code: "unbalanced_braces",
		});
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

	it("marks a snippet deleted and removes its files in one locked step", async () => {
		const row = await internalSnippet.create(access, { name: "locked", server_config: "client_max_body_size 1m;" });
		const realWithLock = internalNginx.withLock;
		const realRemove = internalNginx.removeSnippetFilesLocked;
		let inLock = false;
		const seen = [];
		internalNginx.withLock = async (fn) => {
			inLock = true;
			try {
				return await realWithLock(fn);
			} finally {
				inLock = false;
			}
		};
		internalNginx.removeSnippetFilesLocked = (name) => {
			seen.push({ name, inLock });
			return realRemove(name);
		};
		try {
			await internalSnippet.delete(access, { id: row.id });
		} finally {
			internalNginx.withLock = realWithLock;
			internalNginx.removeSnippetFilesLocked = realRemove;
		}
		assert.deepEqual(seen, [{ name: "locked", inLock: true }]);
		assert.equal(file("/data/nginx/snippets/locked.server.conf"), null);
		// a snippet of the same name created right after keeps its files
		await internalSnippet.create(access, { name: "locked", server_config: "client_max_body_size 2m;" });
		assert.equal(file("/data/nginx/snippets/locked.server.conf"), "client_max_body_size 2m;");
	});

	it("stores a part of 64 KiB of multibyte text, and refuses one with more bytes", async () => {
		// 21000 three-byte characters: 63002 bytes, more than a TEXT column on MySQL would hold as characters go
		const big = `# ${"€".repeat(21000)}`;
		const row = await internalSnippet.create(access, { name: "big", server_config: big });
		assert.equal((await db("nginx_snippet").where("id", row.id).first()).server_config, big);
		assert.equal(file("/data/nginx/snippets/big.server.conf"), big);
		const err = await internalSnippet.update(access, { id: row.id, server_config: `# ${"€".repeat(30000)}` }).then(
			() => null,
			(e) => e,
		);
		assert.ok(err instanceof errs.ValidationError, err?.message);
		assert.equal(err.details?.code, "too_long");
		assert.equal((await db("nginx_snippet").where("id", row.id).first()).server_config, big);
		await internalSnippet.delete(access, { id: row.id });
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

	it("puts the host's location part into every custom location, also regex, exact and named ones", async () => {
		const paths = ["/api", "~ ^/", "^~ /static", "= /", "@fallback", "/admin"];
		const id = await insertHost({
			snippets: ["authelia"],
			locations: paths.map((p) => loc(p, p === "/admin" ? { snippets: ["authelia"] } : {})),
		});
		const text = await writeHostConfig(id);
		for (const path of paths) {
			const block = statementsIn(text, `location ${path} {`);
			// once, also where the location has the snippet itself
			assert.equal(block.split(locationInclude).length - 1, 1, block);
		}
		assert.ok(statementsIn(text, "location / {").includes(locationInclude));
		assert.equal(text.split(serverInclude).length - 1, 1);
	});

	it("covers the cached assets of the host and of its custom locations, also with a custom location at /", async () => {
		for (const paths of [["/"], ["/", "/api"], ["/api"], ["~ ^/"]]) {
			const id = await insertHost({
				snippets: ["authelia"],
				caching_enabled: 1,
				locations: paths.map((p) => loc(p)),
			});
			const text = await writeHostConfig(id);
			// no plain asset location at server level that would serve *.js past the auth_request
			assert.ok(!text.includes("include conf.d/include/assets.conf;"), text);
			const assets = statementsIn(text, "location ~* ^.*\\.(css|js");
			assert.ok(assets.includes(locationInclude), assets);
			for (const path of paths) {
				const block = statementsIn(text, `location ${path} {`);
				assert.ok(block.includes(locationInclude), block);
			}
		}
	});

	// the minimal server of a blocked host, from its comment to the end
	const blockStatement = (text) => {
		const start = text.indexOf("# npm: a snippet this host uses is missing");
		return start === -1 ? null : text.slice(start);
	};

	it("answers every request to a host with 503 when one of its own snippets is missing", async () => {
		const id = await insertHost({ snippets: ["ghost", "authelia"], caching_enabled: 1 });
		const text = await writeHostConfig(id);
		assert.ok(!text.includes("ghost"));
		const block = blockStatement(text);
		assert.ok(block, text);
		assert.match(block, /location \/ \{\s*return 503;\s*\}/);
		// nothing else of the host: no asset location, no snippet, no proxy_pass
		assert.ok(!text.includes("location ~*"), text);
		assert.ok(!text.includes("/data/nginx/snippets/"), text);
		assert.ok(!text.includes("proxy.conf"), text);
		const meta = await internalNginx.configure(proxyHostModel, "proxy_host", await hostRow(id), { reload: false });
		assert.deepEqual(meta.nginx_snippets, {
			applied: ["authelia"],
			missing: ["ghost"],
			unplaced: [],
			refused: [],
			blocked: ["ghost"],
			shadowed: [],
		});
		assert.equal(meta.nginx_online, true);
	});

	it("blocks every host that uses a snippet saved before plain prefix server part locations were refused", async () => {
		const legacy = "location /internal/legacy {\n  internal;\n  proxy_pass http://127.0.0.1:9091;\n}";
		await db("nginx_snippet").insert({
			...ts,
			owner_user_id: 1,
			name: "legacy",
			description: "",
			server_config: legacy,
			location_config: "auth_request /internal/legacy;",
			meta: "{}",
		});
		const onHost = await insertHost({ snippets: ["legacy"] });
		const onLocation = await insertHost({
			snippets: [],
			locations: [loc("/admin", { snippets: ["legacy"] }), loc("/public")],
		});
		for (const id of [onHost, onLocation]) {
			const meta = await internalNginx.configure(proxyHostModel, "proxy_host", await hostRow(id), {
				reload: false,
			});
			const text = file(`/data/nginx/proxy_host/${id}.conf`);
			assert.match(blockStatement(text) || "", /return 503;/, text);
			// none of its files are included
			assert.ok(!text.includes("legacy."), text);
			assert.deepEqual(meta.nginx_snippets.refused, ["legacy"]);
			assert.deepEqual(meta.nginx_snippets.blocked, ["legacy"]);
			assert.deepEqual(meta.nginx_snippets.missing, []);
			assert.equal(meta.nginx_online, true);
		}
		// found at startup, so the hosts that use it are regenerated
		assert.deepEqual(await internalNginx.refusedSnippetNames(), ["legacy"]);
		// fixed with ^~: served again
		const row = await db("nginx_snippet").where("name", "legacy").first();
		await internalSnippet.update(access, {
			id: row.id,
			server_config: legacy.replace("location /", "location ^~ /"),
		});
		const meta = (await hostRow(onHost)).meta;
		assert.deepEqual(meta.nginx_snippets.refused, []);
		assert.deepEqual(meta.nginx_snippets.blocked, []);
		const text = file(`/data/nginx/proxy_host/${onHost}.conf`);
		assert.equal(blockStatement(text), null);
		assert.ok(text.includes("include /data/nginx/snippets/legacy.server.conf;"), text);
		assert.deepEqual(await internalNginx.refusedSnippetNames(), []);
		for (const id of [onHost, onLocation]) {
			await db("proxy_host").where("id", id).update({ snippets: "[]", locations: "[]" });
		}
		await internalSnippet.delete(access, { id: row.id });
	});

	it("keeps ACME challenges of a blocked host with a Let's Encrypt certificate working", async () => {
		const host = await hostRow(await insertHost({ snippets: ["ghost"] }));
		const text = await internalNginx.generateConfig("proxy_host", {
			...host,
			certificate_id: 7,
			certificate: { id: 7, provider: "letsencrypt" },
		});
		const block = blockStatement(text);
		assert.match(block, /location \/ \{\s*return 503;\s*\}/);
		assert.ok(text.includes("include conf.d/include/letsencrypt-acme-challenge.conf;"));
	});

	it("renders a blocked host as a minimal server: no custom location, advanced config or asset location (rv6 T1)", async () => {
		// a user's location inside the challenge path was chosen over NPM's challenge location and served the app
		// past the 503 of a blocked host
		const id = await insertHost({
			snippets: ["ghost"],
			caching_enabled: 1,
			advanced_config: "location ~ ^/adv { proxy_pass http://127.0.0.1:8081; }",
			locations: [
				loc("/.well-known/acme-challenge/x", { forward_path: "/" }),
				loc("= /.well-known/acme-challenge/y"),
			],
		});
		const host = await hostRow(id);
		const text = await internalNginx.generateConfig("proxy_host", {
			...host,
			certificate_id: 7,
			certificate: { id: 7, provider: "letsencrypt" },
			ssl_forced: 1,
			hsts_enabled: 1,
		});
		const server = text.slice(text.indexOf("server {"));
		const locations = server.match(/^\s*location [^{]*\{/gm).map((l) => l.trim());
		assert.deepEqual(locations, ["location / {"], server);
		assert.ok(server.includes("include conf.d/include/letsencrypt-acme-challenge.conf;"));
		for (const absent of [
			"acme-challenge/x",
			"acme-challenge/y",
			"^/adv",
			"proxy_pass",
			"Strict-Transport-Security",
			"force-ssl",
			"server_proxy",
			"assets.conf",
		]) {
			assert.ok(!server.includes(absent), `${absent} in:\n${server}`);
		}
	});

	it("doesn't block a host whose snippets all exist", async () => {
		const id = await insertHost({ snippets: ["authelia"], locations: [loc("/a", { snippets: ["authelia"] })] });
		const text = await writeHostConfig(id);
		assert.equal(blockStatement(text), null);
		assert.ok(!text.includes("return 503;"));
	});

	it("replaces a custom location with a missing snippet by a 503 stub, the others are served", async () => {
		const id = await insertHost({
			snippets: [],
			locations: [
				loc("/admin", { snippets: ["ghost", "authelia"] }),
				loc("/public"),
				loc("/off", { enabled: false, snippets: ["ghost"] }),
			],
		});
		const meta = await internalNginx.configure(proxyHostModel, "proxy_host", await hostRow(id), { reload: false });
		const text = file(`/data/nginx/proxy_host/${id}.conf`);
		const admin = statementsIn(text, "location /admin {");
		assert.match(admin, /return 503;/);
		assert.ok(!admin.includes("proxy_pass"), admin);
		assert.ok(statementsIn(text, "location /public {").includes("proxy_pass"));
		assert.equal(blockStatement(text), null);
		assert.deepEqual(meta.nginx_locations[0], {
			index: 0,
			path: "/admin",
			status: "quarantined",
			mode: null,
			code: "missing_snippet",
			params: { names: "ghost" },
			message:
				"Not served (503): it uses the snippet ghost, which doesn't exist (any more). Create the snippet again or take it off the location.",
		});
		assert.equal(meta.nginx_locations[1].status, "ok");
		assert.equal(meta.nginx_locations[2].status, "disabled");
		assert.deepEqual(meta.nginx_snippets.blocked, []);
		assert.deepEqual(meta.nginx_snippets.missing, ["ghost"]);
	});

	it("blocks a host whose own location / leaves the location part of its snippet nowhere", async () => {
		const id = await insertHost({ snippets: ["authelia"], advanced_config: "location / {\n  return 204;\n}" });
		const text = await writeHostConfig(id);
		assert.match(blockStatement(text) || "", /return 503;/);
	});

	it("blocks a host whose advanced config defines any location next to the host's snippets", async () => {
		for (const advanced of [
			"location /x {\n  return 204;\n}",
			"location ~ ^/ { return 204; }",
			"location @n { return 204; }",
		]) {
			const id = await insertHost({ snippets: ["authelia"], advanced_config: advanced, locations: [loc("/")] });
			const meta = await internalNginx.configure(proxyHostModel, "proxy_host", await hostRow(id), {
				reload: false,
			});
			assert.match(blockStatement(file(`/data/nginx/proxy_host/${id}.conf`)) || "", /return 503;/, advanced);
			assert.deepEqual(meta.nginx_snippets.unplaced, ["authelia"]);
		}
		// a location in a file the advanced config includes
		fs.mkdirSync("/data/nginx/custom", { recursive: true });
		fs.writeFileSync("/data/nginx/custom/locs.conf", "location /hidden { return 204; }\n");
		const id = await insertHost({
			snippets: ["authelia"],
			advanced_config: "include /data/nginx/custom/locs.conf;",
		});
		assert.match(blockStatement(await writeHostConfig(id)) || "", /return 503;/);
		// a snippet without a location part, or one on a location only, is not affected
		const other = await insertHost({
			advanced_config: "location /x { return 204; }",
			locations: [loc("/a", { snippets: ["authelia"] })],
		});
		assert.equal(blockStatement(await writeHostConfig(other)), null);
	});

	it("doesn't leave out a location with snippets that nginx rejects even as a stub: the host fails instead", () => {
		const host = { locations: [loc("/admin", { snippets: ["authelia"] }), loc("/plain")] };
		const parsed = { message: "duplicate location", file: null, line: null, output: "" };
		const stubbed = (index, code = "rejected") => ({ index, status: "quarantined", stub: true, code, mode: null });
		assert.equal(
			internalNginx.quarantineLocation(stubbed(0), host, parsed, () => null),
			false,
		);
		assert.equal(
			internalNginx.quarantineLocation(stubbed(1, "missing_snippet"), host, parsed, () => null),
			false,
		);
		const plain = stubbed(1);
		assert.equal(
			internalNginx.quarantineLocation(plain, host, parsed, () => null),
			true,
		);
		assert.equal(plain.code, "omitted");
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

	const statementsOf = (text, open) => {
		const start = text.indexOf(open);
		assert.notEqual(start, -1, `${open} not in:\n${text}`);
		const indent = text.slice(text.lastIndexOf("\n", start) + 1, start);
		return text.slice(start, text.indexOf(`\n${indent}}`, start));
	};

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

	it("refuses host snippets whose location part can't cover the host (locations in the advanced config)", async () => {
		const own = "location / {\n  return 204;\n}";
		const err = await internalProxyHost
			.create(access, payload({ snippets: ["authelia"], advanced_config: own }))
			.then(
				() => null,
				(e) => e,
			);
		assert.ok(err instanceof errs.ValidationError, err?.message);
		assert.equal(err.message_i18n, "snippets.unplaced-refused");
		assert.match(err.message, /authelia can't cover the whole host/);
		// any location of the advanced config, not only location /
		await assert.rejects(
			internalProxyHost.create(
				access,
				payload({ snippets: ["authelia"], advanced_config: "location /internal-api { proxy_pass http://x; }" }),
			),
			/can't cover/,
		);
		// on a location instead, or with a snippet without a location part, it applies
		await internalProxyHost.create(
			access,
			payload({ advanced_config: own, locations: [loc("/a", { snippets: ["authelia"] })] }),
		);
		const internalHostTest = await load("internal/host-test.js");
		await assert.rejects(
			internalHostTest.test(access, "proxy_host", payload({ snippets: ["authelia"], advanced_config: own })),
			/can't cover/,
		);

		// a host saved like that before: an admin has to resolve it, a user who can't change it may still save
		const id = await insertHost({ snippets: ["authelia"], advanced_config: own });
		await assert.rejects(internalProxyHost.update(access, { id, forward_port: 8091 }), /can't cover/);
		await internalProxyHost.update(userAccess(), { id, forward_port: 8092 });
		assert.equal((await hostRow(id)).forward_port, 8092);
		await internalProxyHost.update(access, { id, advanced_config: "" });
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
		// sent back unchanged, also with another modifier (the same nginx location)
		await internalProxyHost.update(user, {
			id,
			snippets: ["authelia"],
			locations: [loc("^~ /admin", { snippets: ["authelia"] })],
		});
		saved = await hostRow(id);
		assert.equal(saved.locations[0].path, "^~ /admin");
		assert.deepEqual(saved.locations[0].snippets, ["authelia"]);

		for (const change of [
			{ snippets: [] },
			{ snippets: ["authelia", "other"] },
			{ locations: [loc("/admin", { snippets: [] })] },
			{ locations: [loc("/admin2", { snippets: ["authelia"] })] },
			{ locations: [loc("/admin", { snippets: ["authelia"] }), loc("/copy", { snippets: ["authelia"] })] },
			{ locations: [loc("/admin", { snippets: ["authelia"] }), loc("/new", { snippets: ["headers"] })] },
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

	// the bypasses a security review found (an admin protected /admin; a user who isn't an admin edits the host)
	it("keeps a location's snippet when a user rewrites the path as '^~ /admin', '/admin/' or '= /admin'", async () => {
		const user = userAccess();
		for (const path of ["^~ /admin", "/admin/", "= /admin", "~ ^/admin"]) {
			const id = await insertHost({ locations: [loc("/admin", { snippets: ["authelia"] })] });
			await assert.rejects(
				internalProxyHost.update(user, { id, locations: [loc(path, { snippets: [] })] }),
				errs.PermissionError,
				path,
			);
			const saved = await hostRow(id);
			assert.deepEqual(
				saved.locations.map((l) => [l.path, l.snippets]),
				[["/admin", ["authelia"]]],
			);
			assert.ok((await writeHostConfig(id)).includes("authelia.location.conf"), path);
		}
		// '^~ /admin' without sending snippets keeps them
		const id = await insertHost({ locations: [loc("/admin", { snippets: ["authelia"] })] });
		await internalProxyHost.update(user, { id, locations: [loc("^~ /admin")] });
		assert.deepEqual((await hostRow(id)).locations[0].snippets, ["authelia"]);
		assert.ok(statementsOf(await writeHostConfig(id), "location ^~ /admin {").includes("authelia.location.conf"));
	});

	it("refuses deleting, switching off or shadowing a location with snippets for users who aren't admins", async () => {
		const user = userAccess();
		const id = await insertHost({ locations: [loc("/admin", { snippets: ["authelia"] }), loc("/blog")] });
		const keep = loc("/admin", { snippets: ["authelia"] });
		for (const locations of [
			[loc("/blog")],
			[],
			[loc("/admin", { snippets: ["authelia"], enabled: false }), loc("/blog")],
			[keep, loc("/blog"), loc("~ ^/admin")],
			[keep, loc("/blog"), loc("/admin/settings")],
			[keep, loc("/admin/x")],
		]) {
			await assert.rejects(
				internalProxyHost.update(user, { id, locations }),
				errs.PermissionError,
				JSON.stringify(locations.map((l) => l.path)),
			);
		}
		// unrelated changes are fine
		await internalProxyHost.update(user, { id, locations: [keep, loc("/shop")] });
		assert.deepEqual(
			(await hostRow(id)).locations.map((l) => [l.path, l.snippets]),
			[
				["/admin", ["authelia"]],
				["/shop", []],
			],
		);
	});

	it("protects every location of a host with host snippets, also ones a user adds", async () => {
		const user = userAccess();
		for (const path of ["= /", "^~ /", "/", "/api", "@named"]) {
			const id = await insertHost({ snippets: ["authelia"], locations: [loc("/admin-api")] });
			await internalProxyHost.update(user, {
				id,
				locations: [loc("/admin-api"), loc(path, { forward_port: 8080 })],
			});
			const text = await writeHostConfig(id);
			for (const p of ["/admin-api", path]) {
				assert.ok(statementsOf(text, `location ${p} {`).includes("authelia.location.conf"), `${path}: ${p}`);
			}
		}
	});

	it("refuses a user's location that would catch the auth subrequest to a snippet's internal location", async () => {
		const user = userAccess();
		const id = await insertHost({ snippets: ["authelia"], locations: [loc("/a")] });
		for (const path of ["~ ^/", "~* /authz$", "= /internal/authelia/authz", "/internal/authelia/authz/x"]) {
			await assert.rejects(
				internalProxyHost.update(user, { id, locations: [loc("/a"), loc(path)] }),
				errs.PermissionError,
				path,
			);
		}
		// also on a host where only a custom location uses the snippet
		const other = await insertHost({ locations: [loc("/admin", { snippets: ["authelia"] })] });
		await assert.rejects(
			internalProxyHost.update(user, {
				id: other,
				locations: [loc("/admin", { snippets: ["authelia"] }), loc("= /internal/authelia/authz")],
			}),
			errs.PermissionError,
		);
		// admins may (their snippets should use ^~ for the internal location, see the docs)
		await internalProxyHost.update(access, { id, locations: [loc("/a"), loc("~ ^/")] });
		// the user may keep the admin's regex location
		await internalProxyHost.update(user, { id, locations: [loc("/a"), loc("~ ^/")] });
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

// The bypasses of the second security review (scratchpad snrv2/rv*.sh on real nginx), with the real modules: what
// is saved is refused where it can be, and what is stored anyway (by an older version, directly in the database,
// or before an admin added a snippet) is rendered fail closed.
describe("render-time snippet enforcement", () => {
	const statementsOf = (text, open) => {
		const start = text.indexOf(open);
		if (start === -1) {
			return null;
		}
		const indent = text.slice(text.lastIndexOf("\n", start) + 1, start);
		return text.slice(start, text.indexOf(`\n${indent}}`, start));
	};
	const payload = (extra = {}) => ({
		domain_names: [`rv${nextHostId++}.example.com`],
		forward_scheme: "http",
		forward_host: "127.0.0.1",
		forward_port: 80,
		...extra,
	});
	const accessList = async (satisfyAny) => {
		const [listId] = await db("access_list").insert({
			owner_user_id: 1,
			name: `open${nextHostId++}`,
			satisfy_any: satisfyAny ? 1 : 0,
			pass_auth: 0,
			meta: "{}",
			...ts,
		});
		await db("access_list_client").insert({
			access_list_id: listId,
			address: "all",
			directive: "allow",
			meta: "{}",
			...ts,
		});
		return listId;
	};

	before(async () => {
		if (!(await internalSnippet.getAll(access)).some((s) => s.name === "authelia")) {
			await internalSnippet.create(access, {
				name: "authelia",
				server_config: SERVER,
				location_config: LOCATION,
			});
		}
	});

	it("refuses a user's quoted regex, ^~ and exact locations (rv2 N1)", async () => {
		const user = userAccess();
		const admin = await insertHost({ locations: [loc("/admin", { snippets: ["authelia"] })] });
		for (const path of ['"^~/admin/"', '"~^/admin"', '"=/internal/authelia/authz"', "'=/admin'"]) {
			await assert.rejects(
				internalProxyHost.update(user, {
					id: admin,
					locations: [loc("/admin", { snippets: ["authelia"] }), loc(path)],
				}),
				errs.PermissionError,
				path,
			);
		}
		const onHost = await insertHost({ snippets: ["authelia"], locations: [loc("/api")] });
		for (const path of ['"=/internal/authelia/authz"', '"^~/internal/authelia/authz/"', '"~^/"']) {
			await assert.rejects(
				internalProxyHost.update(user, { id: onHost, locations: [loc("/api"), loc(path)] }),
				errs.PermissionError,
				path,
			);
		}
	});

	it("renders stored quoted bypass locations fail closed (rv2 N1, N1b, N1d)", async () => {
		const cases = [
			// a location with the snippet, and a quoted ^~ / regex location that takes its requests: 503 stub
			{
				fields: { locations: [loc("/admin", { snippets: ["authelia"] }), loc('"^~/admin/"')] },
				stub: '"^~/admin/"',
			},
			{
				fields: { locations: [loc("/admin", { snippets: ["authelia"] }), loc('"~^/admin"')] },
				stub: '"~^/admin"',
			},
			// a quoted exact location that catches the auth subrequest: not rendered at all
			{
				fields: { locations: [loc("/admin", { snippets: ["authelia"] }), loc('"=/internal/authelia/authz"')] },
				gone: '"=/internal/authelia/authz"',
			},
			{
				fields: { snippets: ["authelia"], locations: [loc("/api"), loc('"=/internal/authelia/authz"')] },
				gone: '"=/internal/authelia/authz"',
			},
		];
		for (const { fields, stub, gone } of cases) {
			const id = await insertHost(fields);
			const meta = await internalNginx.configure(proxyHostModel, "proxy_host", await hostRow(id), {
				reload: false,
			});
			const text = file(`/data/nginx/proxy_host/${id}.conf`);
			const path = stub || gone;
			const state = meta.nginx_locations[1];
			assert.equal(state.status, "quarantined", path);
			assert.equal(state.code, "snippet_conflict", path);
			assert.ok(meta.nginx_snippets.shadowed.length, path);
			if (stub) {
				assert.match(statementsOf(text, `location ${path} {`), /return 503;/, path);
			} else {
				assert.equal(statementsOf(text, `location ${path} {`), null, path);
				assert.match(text, /# npm-location 1 quarantined, not rendered/);
			}
			// the protected location is served with its snippet
			const first = fields.snippets ? "location /api {" : "location /admin {";
			assert.ok(statementsOf(text, first).includes("authelia.location.conf"), path);
		}
	});

	it("refuses an admin's save that would let a planted location bypass a snippet (rv4 N2), and renders it closed", async () => {
		const user = userAccess();
		const created = await internalProxyHost.create(
			user,
			payload({ locations: [loc("= /internal/authelia/authz")] }),
		);
		await assert.rejects(
			internalProxyHost.update(access, { id: created.id, snippets: ["authelia"] }),
			(err) => err instanceof errs.ValidationError && err.message_i18n === "snippets.conflict-refused",
		);
		assert.deepEqual((await hostRow(created.id)).snippets, []);
		// stored anyway (eg. before this check existed): the location is left out, / goes through the snippet
		await db("proxy_host")
			.where("id", created.id)
			.update({ snippets: JSON.stringify(["authelia"]) });
		const meta = await internalNginx.configure(proxyHostModel, "proxy_host", await hostRow(created.id), {
			reload: false,
		});
		assert.deepEqual(meta.nginx_snippets.shadowed, [
			{
				path: "= /internal/authelia/authz",
				by: "location ^~ /internal/authelia/authz",
				reason: "server_location",
			},
		]);
		const text = file(`/data/nginx/proxy_host/${created.id}.conf`);
		assert.equal(statementsOf(text, "location = /internal/authelia/authz {"), null);
		assert.ok(statementsOf(text, "location / {").includes("authelia.location.conf"));
	});

	it("blocks a host whose asset cache would serve a regex location's assets without its snippet", async () => {
		await assert.rejects(
			internalProxyHost.create(
				access,
				payload({ caching_enabled: true, locations: [loc("~ ^/admin", { snippets: ["authelia"] })] }),
			),
			(err) => err instanceof errs.ValidationError && err.message_i18n === "snippets.conflict-refused",
		);
		const id = await insertHost({ caching_enabled: 1, locations: [loc("~ ^/admin", { snippets: ["authelia"] })] });
		const meta = await internalNginx.configure(proxyHostModel, "proxy_host", await hostRow(id), { reload: false });
		assert.deepEqual(meta.nginx_snippets.blocked, ["authelia"]);
		assert.equal(meta.nginx_snippets.shadowed[0].reason, "asset_cache");
		assert.match(file(`/data/nginx/proxy_host/${id}.conf`), /^\s*return 503;$/m);
	});

	it("makes access lists satisfy all where snippets apply (rv3 N3), also after the list is switched to satisfy any", async () => {
		const anyList = await accessList(true);
		const onLocation = await insertHost({
			locations: [loc("/admin", { snippets: ["authelia"], access_list_id: anyList }), loc("/open")],
		});
		const onHost = await insertHost({ snippets: ["authelia"], access_list_id: anyList, locations: [loc("/api")] });
		const plain = await insertHost({ access_list_id: anyList });
		const text1 = await writeHostConfig(onLocation);
		assert.match(statementsOf(text1, "location /admin {"), /satisfy all;/);
		assert.doesNotMatch(statementsOf(text1, "location /admin {"), /satisfy any;/);
		const text2 = await writeHostConfig(onHost);
		for (const open of ["location / {", "location /api {"]) {
			assert.match(statementsOf(text2, open), /satisfy all;/, open);
			assert.doesNotMatch(statementsOf(text2, open), /satisfy any;/, open);
		}
		// without snippets the list stays as it is
		assert.match(await writeHostConfig(plain), /satisfy any;/);

		// a list switched to satisfy any later (its update regenerates the hosts that use it, see
		// internal/access-list.js; checked on real nginx by snrv2/rv4.sh): still satisfy all there
		const laterList = await accessList(false);
		const later = await insertHost({ snippets: ["authelia"], access_list_id: laterList });
		await db("access_list").where("id", laterList).update({ satisfy_any: 1 });
		const text3 = await writeHostConfig(later);
		assert.match(statementsOf(text3, "location / {"), /satisfy all;/);
		assert.doesNotMatch(text3, /satisfy any;/);
	});

	it("keeps users who aren't admins from changing access lists of hosts and locations with snippets", async () => {
		const user = userAccess();
		const list = await accessList(true);
		const onHost = await insertHost({ snippets: ["authelia"], locations: [loc("/api")] });
		await assert.rejects(
			internalProxyHost.update(user, { id: onHost, access_list_id: list }),
			errs.PermissionError,
		);
		await assert.rejects(
			internalProxyHost.update(user, { id: onHost, locations: [loc("/api", { access_list_id: list })] }),
			errs.PermissionError,
		);
		const onLocation = await insertHost({ locations: [loc("/admin", { snippets: ["authelia"] }), loc("/open")] });
		await assert.rejects(
			internalProxyHost.update(user, {
				id: onLocation,
				locations: [loc("/admin", { snippets: ["authelia"], access_list_id: list }), loc("/open")],
			}),
			errs.PermissionError,
		);
		// unchanged (omitted or the same) is fine, and so are the other locations of a host without host snippets
		await internalProxyHost.update(user, { id: onHost, access_list_id: 0, forward_port: 8099 });
		await internalProxyHost.update(user, {
			id: onLocation,
			locations: [loc("/admin", { snippets: ["authelia"] }), loc("/open", { access_list_id: list })],
		});
	});

	it("checks a user's update again against the row under the lock (update race)", async () => {
		const user = userAccess();
		const id = await insertHost({ locations: [loc("/api")] });
		const withLock = internalNginx.withLock;
		let raced = false;
		internalNginx.withLock = async (fn) => {
			if (!raced) {
				raced = true;
				// an admin adds the snippet between the user's checks and the locked patch
				await db("proxy_host")
					.where("id", id)
					.update({ snippets: JSON.stringify(["authelia"]) });
			}
			return withLock(fn);
		};
		try {
			await assert.rejects(
				internalProxyHost.update(user, { id, locations: [loc("/api"), loc("= /internal/authelia/authz")] }),
				errs.PermissionError,
			);
		} finally {
			internalNginx.withLock = withLock;
		}
		const row = await hostRow(id);
		assert.deepEqual(
			row.locations.map((l) => l.path),
			["/api"],
		);
	});

	it("refuses a location within the ACME challenge path on hosts with snippets, and renders it as a stub (rv6 T1)", async () => {
		const user = userAccess();
		const acme = loc("/.well-known/acme-challenge/x", { forward_path: "/" });
		const refused = (err) =>
			err instanceof errs.ValidationError && err.message_i18n === "snippets.conflict-refused";
		// a host served with its snippet, and one blocked by a missing one
		const served = await insertHost({ snippets: ["authelia"], locations: [loc("/api")] });
		const blocked = await insertHost({ snippets: ["ghost"] });
		for (const id of [served, blocked]) {
			await assert.rejects(internalProxyHost.update(user, { id, locations: [loc("/api"), acme] }), refused);
			await assert.rejects(internalProxyHost.update(access, { id, locations: [loc("/api"), acme] }), refused);
			assert.ok(!(await hostRow(id)).locations.some((l) => l.path.includes("acme")));
		}
		await assert.rejects(
			internalProxyHost.create(access, payload({ locations: [loc("/admin", { snippets: ["authelia"] }), acme] })),
			refused,
		);
		// stored anyway: a 503 stub on a host that is served
		const stored = await insertHost({ snippets: ["authelia"], locations: [acme] });
		const meta = await internalNginx.configure(proxyHostModel, "proxy_host", await hostRow(stored), {
			reload: false,
		});
		assert.deepEqual(meta.nginx_snippets.shadowed, [
			{ path: "/.well-known/acme-challenge/x", by: "^~ /.well-known/acme-challenge/", reason: "acme_challenge" },
		]);
		assert.equal(meta.nginx_locations[0].code, "snippet_conflict");
		const text = file(`/data/nginx/proxy_host/${stored}.conf`);
		const stub = statementsOf(text, "location /.well-known/acme-challenge/x {");
		assert.match(stub, /return 503;/);
		assert.ok(!stub.includes("proxy_pass"), stub);
		// hosts without snippets keep upstream's behaviour
		const plain = await internalProxyHost.create(user, payload({ locations: [acme] }));
		assert.equal((await hostRow(plain.id)).locations.length, 1);
	});

	it("blocks a host whose advanced config has a location that takes requests from a location snippet (rv6 T2)", async () => {
		const refused = (err) =>
			err instanceof errs.ValidationError && err.message_i18n === "snippets.conflict-refused";
		const advanced = "location ~ ^/admin/x {\n  proxy_pass http://127.0.0.1:8081;\n}";
		const locations = [loc("/admin", { snippets: ["authelia"] })];
		await assert.rejects(
			internalProxyHost.create(access, payload({ advanced_config: advanced, locations })),
			refused,
		);
		// an exact location catching the auth subrequest, and a location in an included file
		fs.mkdirSync("/data/nginx/custom", { recursive: true });
		fs.writeFileSync(
			"/data/nginx/custom/rv6t2.conf",
			"location ^~ /admin/y { proxy_pass http://127.0.0.1:8081; }\n",
		);
		for (const other of [
			"location = /internal/authelia/authz { return 200; }",
			"include /data/nginx/custom/rv6t2.conf;",
		]) {
			await assert.rejects(
				internalProxyHost.create(access, payload({ advanced_config: other, locations })),
				refused,
			);
		}
		// an existing host: the admin adds the location to its advanced config
		const created = await internalProxyHost.create(access, payload({ locations }));
		await assert.rejects(internalProxyHost.update(access, { id: created.id, advanced_config: advanced }), refused);
		// stored anyway: the whole host answers 503 (the admin's text can't be replaced by a stub)
		const id = await insertHost({ advanced_config: advanced, locations });
		const meta = await internalNginx.configure(proxyHostModel, "proxy_host", await hostRow(id), { reload: false });
		assert.deepEqual(meta.nginx_snippets.shadowed, [
			{ path: "~ ^/admin/x", by: "/admin", reason: "advanced_config" },
		]);
		assert.deepEqual(meta.nginx_snippets.blocked, ["authelia"]);
		const text = file(`/data/nginx/proxy_host/${id}.conf`);
		assert.ok(!text.includes("^/admin/x"), text);
		assert.match(text, /location \/ \{\s*return 503;\s*\}/);
		// a location elsewhere is fine
		await internalProxyHost.create(
			access,
			payload({ advanced_config: "location ~ ^/public { return 204; }", locations }),
		);
	});

	it("blocks a host where a snippet's server part takes requests from a location snippet (rv6 T3)", async () => {
		const refused = (err) =>
			err instanceof errs.ValidationError && err.message_i18n === "snippets.conflict-refused";
		await internalSnippet.create(access, {
			name: "apipass",
			server_config: "location ^~ /admin/api {\n  proxy_pass http://127.0.0.1:8081;\n}",
			location_config: "",
		});
		await internalSnippet.create(access, { name: "later", server_config: "", location_config: "" });
		const locations = [loc("/admin", { snippets: ["authelia"] })];
		await assert.rejects(internalProxyHost.create(access, payload({ snippets: ["apipass"], locations })), refused);
		await assert.rejects(
			internalProxyHost.create(
				access,
				payload({ locations: [...locations, loc("/b", { snippets: ["apipass"] })] }),
			),
			refused,
		);
		// the snippet edit that adds such a location to a host that uses it
		const created = await internalProxyHost.create(access, payload({ snippets: ["later"], locations }));
		const later = (await internalSnippet.getAll(access)).find((row) => row.name === "later");
		await assert.rejects(
			internalSnippet.update(access, { id: later.id, server_config: "location = /admin/z { return 200; }" }),
			(err) => err instanceof errs.ValidationError && err.message_i18n === "snippets.conflict-hosts",
		);
		assert.equal((await internalSnippet.getAll(access)).find((row) => row.name === "later").server_config, "");
		// a server part location of the snippet that protects the location itself is part of it (Authentik's outpost)
		await internalProxyHost.update(access, {
			id: created.id,
			snippets: [],
			locations: [loc("/", { snippets: ["authelia"] })],
		});
		// stored anyway: blocked
		const id = await insertHost({ snippets: ["apipass"], locations });
		const meta = await internalNginx.configure(proxyHostModel, "proxy_host", await hostRow(id), { reload: false });
		assert.deepEqual(meta.nginx_snippets.shadowed, [
			{ path: "^~ /admin/api", by: "/admin", reason: "server_part" },
		]);
		assert.deepEqual(meta.nginx_snippets.blocked, ["authelia"]);
		assert.ok(!file(`/data/nginx/proxy_host/${id}.conf`).includes("apipass"));
		for (const hostId of [id, created.id]) {
			await db("proxy_host").where("id", hostId).update({ snippets: "[]", locations: "[]" });
		}
	});

	it("puts the host's access list into the server-level asset location (rv7 T6)", async () => {
		// conf.d/include/assets.conf has no access rules: with Cache Assets /secret/report.js skipped the list
		const listed = (text) => statementsOf(text, "location ~* ^.*\\.(css|js");
		for (const satisfyAny of [false, true]) {
			const list = await accessList(satisfyAny);
			const plain = await writeHostConfig(await insertHost({ access_list_id: list, caching_enabled: 1 }));
			assert.ok(!plain.includes("include conf.d/include/assets.conf;"), plain);
			assert.match(listed(plain), /allow all;\s*deny all;/);
			assert.match(listed(plain), new RegExp(`satisfy ${satisfyAny ? "any" : "all"};`));
			assert.match(listed(plain), /include conf.d\/include\/proxy.conf;/);
			// with the host's snippets: satisfy all, and the snippet's location part
			const snipped = await writeHostConfig(
				await insertHost({ access_list_id: list, caching_enabled: 1, snippets: ["authelia"] }),
			);
			assert.match(listed(snipped), /satisfy all;/);
			assert.doesNotMatch(listed(snipped), /satisfy any;/);
			assert.ok(listed(snipped).includes("authelia.location.conf"));
		}
		// a location's own list in its nested asset copy (PR2), the host's list at server level
		const hostList = await accessList(false);
		const ownList = await accessList(true);
		const text = await writeHostConfig(
			await insertHost({
				access_list_id: hostList,
				caching_enabled: 1,
				locations: [loc("/secret", { access_list_id: ownList })],
			}),
		);
		const secret = statementsOf(text, "location /secret {");
		const nested = secret.slice(secret.indexOf("location ~*"));
		assert.match(nested, /satisfy any;/);
		assert.match(listed(text), /satisfy all;/);
		// without a list and snippets: the include as before
		assert.ok(
			(await writeHostConfig(await insertHost({ caching_enabled: 1 }))).includes(
				"include conf.d/include/assets.conf;",
			),
		);
	});

	it("regenerates hosts with snippets at startup when their config predates the checks, also without reconcile", async () => {
		const id = await insertHost({ snippets: ["authelia"], locations: [loc('"=/internal/authelia/authz"')] });
		// as an older version wrote it: no guard marker, the planted location served
		const old =
			'# npm-config-version: 2\nserver {\n  location "=/internal/authelia/authz" {\n    proxy_pass http://127.0.0.1:8081;\n  }\n}\n';
		fs.writeFileSync(`/data/nginx/proxy_host/${id}.conf`, old);
		const ids = await internalNginx.snippetProblemHostIds();
		assert.ok(ids.has(id));
		await internalNginx.reconcileSnippetHosts();
		const text = file(`/data/nginx/proxy_host/${id}.conf`);
		assert.match(text, /# npm-snippets-guard: 1/);
		assert.equal(statementsOf(text, 'location "=/internal/authelia/authz" {'), null);
		// the next start renders it the same way
		const before = file(`/data/nginx/proxy_host/${id}.conf`);
		await internalNginx.reconcileSnippetHosts();
		assert.equal(file(`/data/nginx/proxy_host/${id}.conf`), before);
	});
});
