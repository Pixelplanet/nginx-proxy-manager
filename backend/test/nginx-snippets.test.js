// Named nginx snippets without the database: names, the checks before a save, where the include lines go
// (lib/nginx-snippets.js), and what the npm.snippets / npm.advanced_config labels offer to whom
// (lib/upstream/docker.js, applyLabelPolicy() in lib/upstream/candidates.js).
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
	checkLabelAdvancedConfig,
	checkSnippetPart,
	expandHostSnippets,
	isValidSnippetName,
	LABEL_DIRECTIVES,
	normaliseSnippetList,
	sameSnippetList,
	snippetNamesOfHost,
	splitLabelSnippets,
} from "../lib/nginx-snippets.js";
import { applyLabelPolicy } from "../lib/upstream/candidates.js";
import { containersToCandidates, parseNpmLabels } from "../lib/upstream/docker.js";

const SERVER =
	"location /internal/authelia/authz {\n  internal;\n  proxy_pass http://authelia:9091/api/authz/auth-request;\n}";
const LOCATION = "auth_request /internal/authelia/authz;\nerror_page 401 =302 https://auth.example.com/;";
const snippets = new Map([
	["authelia", { name: "authelia", server_config: SERVER, location_config: LOCATION }],
	["headers", { name: "headers", server_config: "", location_config: "proxy_set_header X-A 1;" }],
	["server-only", { name: "server-only", server_config: "client_max_body_size 1g;", location_config: " \n" }],
]);
const inc = (name, part) => `include /data/nginx/snippets/${name}.${part}.conf;`;

describe("snippet names and lists", () => {
	it("accepts lower case slugs of up to 64 characters only", () => {
		for (const good of ["authelia", "a", "0x", "sso_auth-2", "a".repeat(64)]) {
			assert.equal(isValidSnippetName(good), true, good);
		}
		for (const bad of ["", "-a", "_a", "A", "a.b", "a b", "a/b", "../x", "a;", "a".repeat(65), 7, null]) {
			assert.equal(isValidSnippetName(bad), false, `${bad}`);
		}
	});

	it("normalises lists: trimmed, no duplicates, order kept", () => {
		assert.deepEqual(normaliseSnippetList([" b", "a", "b", "", 3, null]), ["b", "a"]);
		assert.deepEqual(normaliseSnippetList(undefined), []);
		assert.equal(sameSnippetList(["a", "b"], ["a", " b", "a"]), true);
		assert.equal(sameSnippetList(["a", "b"], ["b", "a"]), false);
		assert.equal(sameSnippetList(null, []), true);
	});

	it("collects the names of a host and its locations", () => {
		assert.deepEqual(
			snippetNamesOfHost({ snippets: ["a"], locations: [{ snippets: ["b", "a"] }, { path: "/x" }, null] }),
			["a", "b"],
		);
	});
});

describe("checks before a snippet is saved", () => {
	it("accepts ordinary config, including Lua blocks with braces in strings", () => {
		assert.equal(checkSnippetPart(SERVER), null);
		assert.equal(checkSnippetPart(""), null);
		assert.equal(checkSnippetPart('access_by_lua_block { local s = "}" }'), null);
	});

	it("refuses unbalanced braces, forbidden file directives and very long parts", () => {
		assert.equal(checkSnippetPart("location /a {").code, "unbalanced_braces");
		assert.equal(checkSnippetPart("}").code, "unbalanced_braces");
		assert.equal(checkSnippetPart("include /data/nginx/proxy_host/1.conf;").code, "forbidden_directive");
		assert.equal(checkSnippetPart("access_log /data/nginx/proxy_host/2.conf;").code, "forbidden_directive");
		assert.equal(checkSnippetPart('"include" /data/nginx/proxy_host/1.conf;').code, "forbidden_directive");
		assert.equal(checkSnippetPart("#".repeat(70000)).code, "too_long");
	});
});

describe("npm.advanced_config label checks", () => {
	const refused = (text) => checkLabelAdvancedConfig(text);

	it("offers flat statements of the allowlist", () => {
		assert.deepEqual(checkLabelAdvancedConfig("client_max_body_size 50m;\nproxy_read_timeout 300s;"), {
			code: null,
			reason: null,
			directive: null,
		});
		const all = [
			"proxy_set_header X-Real-IP $remote_addr;",
			"proxy_hide_header X-Powered-By;",
			"proxy_pass_header Server;",
			'add_header X-Frame-Options "SAMEORIGIN" always;',
			'more_set_headers "Server: x";',
			"more_clear_headers X-Powered-By;",
			'more_set_input_headers "X-A: b";',
			"more_clear_input_headers X-B;",
			"client_body_buffer_size 1m;",
			"proxy_buffering off;",
			"proxy_request_buffering off;",
			"proxy_buffer_size 16k;",
			"proxy_buffers 8 16k;",
			"proxy_busy_buffers_size 32k;",
			"proxy_send_timeout 60s;",
			"proxy_connect_timeout 5s;",
			"proxy_http_version 1.1;",
			"proxy_ssl_server_name on;",
			"proxy_redirect http://app/ /;",
			"proxy_cookie_path / /app/;",
			"proxy_cookie_domain app example.com;",
			"proxy_cookie_flags ~ secure;",
			"sub_filter 'http://app' 'https://example.com';",
			"sub_filter_once off;",
			"sub_filter_types text/css;",
			"gzip on;",
			"gzip_types text/plain application/json;",
			"expires 1h;",
			"# a comment\n",
		].join("\n");
		assert.equal(checkLabelAdvancedConfig(all).code, null);
		assert.equal(LABEL_DIRECTIVES.size, 30);
	});

	it("refuses file read and write primitives (the WebDAV upload into /data/nginx/custom/http.conf)", () => {
		for (const [text, directive] of [
			["location /u/ { alias /data/nginx/custom/; dav_methods PUT; }", "location"],
			["location /x { alias /data/; autoindex on; }", "location"],
			["location /x { root /; }", "location"],
			["dav_methods PUT DELETE;", "dav_methods"],
			["alias /data/;", "alias"],
			["root /data;", "root"],
			["client_body_temp_path /data/nginx/custom;", "client_body_temp_path"],
			["proxy_temp_path /data/nginx/custom;", "proxy_temp_path"],
			["proxy_store /data/nginx/custom/http.conf;", "proxy_store"],
			["access_log /data/nginx/custom/http.conf;", "access_log"],
			["error_log /data/nginx/custom/http.conf;", "error_log"],
			["autoindex on;", "autoindex"],
			["try_files /data/keys.json =404;", "try_files"],
		]) {
			assert.deepEqual([refused(text).code, refused(text).directive], ["not_allowed", directive], text);
		}
	});

	it("refuses other upstreams, subrequests, auth and code", () => {
		for (const [text, directive] of [
			["proxy_pass http://127.0.0.1:81;", "proxy_pass"],
			["proxy_pass http://unix:/var/run/docker.sock:/;", "proxy_pass"],
			["auth_request /x;", "auth_request"],
			["mirror /m;", "mirror"],
			["return 200 x;", "return"],
			["rewrite ^ /x;", "rewrite"],
			["set $x 1;", "set"],
			["error_page 401 =200 /;", "error_page"],
			["satisfy any;", "satisfy"],
			["allow all;", "allow"],
			["auth_basic off;", "auth_basic"],
			["proxy_ssl_verify on;", "proxy_ssl_verify"],
			["proxy_ssl_trusted_certificate /data/keys.json;", "proxy_ssl_trusted_certificate"],
			['perl_set $x "sub { 1 }";', "perl_set"],
			["js_content main;", "js_content"],
			["ssi on;", "ssi"],
			["access_by_lua_block { ngx.exit(200) }", "access_by_lua_block"],
			['"content_by_lua" "ngx.say(1)";', "content_by_lua"],
			["set_by_lua_file $x /tmp/x.lua;", "set_by_lua_file"],
			["lua_code_cache off;", "lua_code_cache"],
			["include /etc/passwd;", "include"],
			['"include" /etc/nginx/nginx.conf;', "include"],
			["'include' /etc/nginx/nginx.conf;", "include"],
			["incl\\ude /x;", "incl\\ude"],
			["if ($host) { add_header X 1; }", "if"],
			["limit_except GET { deny all; }", "limit_except"],
			["proxy_set_header X 1;\nlocation /a { }", "location"],
		]) {
			assert.deepEqual([refused(text).code, refused(text).directive], ["not_allowed", directive], text);
		}
		assert.match(refused("location /a { }").reason, /location is not allowed in a label/);
	});

	it("refuses an allowed name used as a block, quoted names nginx reads differently, and bad syntax", () => {
		assert.deepEqual(
			[refused("add_header { x 1; }").code, refused("add_header { x 1; }").directive],
			["not_allowed", "add_header"],
		);
		assert.equal(refused("{ add_header X 1; }").code, "not_allowed");
		assert.equal(refused("add_header X 1").code, "invalid");
		assert.equal(refused("gzip;").code, "invalid");
		// an unterminated quote: never offered
		assert.notEqual(refused('add_header X "1;').code, null);
		// quoted, the name is what nginx reads
		assert.equal(refused('"add_header" X 1;').code, null);
		assert.equal(refused("Add_Header X 1;").code, "not_allowed");
	});

	it("refuses unbalanced braces and more than 16 KiB", () => {
		assert.equal(refused("location / {").code, "unbalanced_braces");
		assert.equal(refused(`# ${"x".repeat(16 * 1024)}`).code, "too_long");
		// bytes, not characters
		assert.equal(refused(`# ${"ü".repeat(8200)}`).code, "too_long");
	});
});

describe("expandHostSnippets", () => {
	it("adds the server part once and the location part to the main location", () => {
		const host = expandHostSnippets(
			{ advanced_config: "client_max_body_size 1m;", snippets: ["authelia", "headers"], locations: [] },
			snippets,
		);
		assert.equal(host.advanced_config, `client_max_body_size 1m;\n${inc("authelia", "server")}`);
		assert.equal(host.npm_snippets_location, `${inc("authelia", "location")}\n    ${inc("headers", "location")}`);
		assert.deepEqual(host.npm_snippets, {
			applied: ["authelia", "headers"],
			missing: [],
			unplaced: [],
			blocked: [],
		});
		assert.equal(host.npm_snippets_blocked, false);
	});

	it("puts a location's snippets into that location, their server parts at server level", () => {
		const host = expandHostSnippets(
			{
				advanced_config: "",
				snippets: [],
				locations: [
					{ path: "/admin", advanced_config: "proxy_set_header X 1;", snippets: ["authelia"] },
					{ path: "/b", advanced_config: "", snippets: ["authelia", "server-only"] },
					{ path: "/off", enabled: false, snippets: ["headers"] },
					{ path: "/plain" },
				],
			},
			snippets,
		);
		assert.equal(host.advanced_config, `${inc("authelia", "server")}\n${inc("server-only", "server")}`);
		assert.equal(host.locations[0].advanced_config, `proxy_set_header X 1;\n${inc("authelia", "location")}`);
		// an empty location part is not included
		assert.equal(host.locations[1].advanced_config, inc("authelia", "location"));
		assert.equal(host.locations[3].advanced_config, undefined);
		assert.equal(host.npm_snippets_location, "");
		assert.deepEqual(host.npm_snippets.applied, ["authelia", "server-only"]);
	});

	it("puts the host's location parts into a custom location at / that replaces the main location", () => {
		const host = expandHostSnippets(
			{
				snippets: ["authelia"],
				locations: [{ path: " / ", advanced_config: "", snippets: ["headers", "authelia"] }],
			},
			snippets,
		);
		assert.equal(host.npm_snippets_location, "");
		assert.equal(
			host.locations[0].advanced_config,
			`${inc("authelia", "location")}\n${inc("headers", "location")}`,
		);
		assert.deepEqual(host.npm_snippets.unplaced, []);
	});

	it("reports the host's location parts as unplaced when the advanced config defines location /", () => {
		const host = expandHostSnippets(
			{ advanced_config: "location / { return 200; }", snippets: ["authelia"] },
			snippets,
			{
				advancedHasDefaultLocation: true,
			},
		);
		assert.equal(host.npm_snippets_location, "");
		assert.deepEqual(host.npm_snippets.unplaced, ["authelia"]);
		// not served without it
		assert.deepEqual(host.npm_snippets.blocked, ["authelia"]);
		assert.equal(host.npm_snippets_blocked, true);
		// the server part still applies
		assert.ok(host.advanced_config.includes(inc("authelia", "server")));
		// a snippet without a location part has nothing to place
		const serverOnly = expandHostSnippets(
			{ advanced_config: "location / { return 200; }", snippets: ["server-only"] },
			snippets,
			{ advancedHasDefaultLocation: true },
		);
		assert.equal(serverOnly.npm_snippets_blocked, false);
	});

	it("blocks the host for an unknown snippet of its own, and marks locations with an unknown one", () => {
		const host = expandHostSnippets(
			{ advanced_config: "", snippets: ["ghost", "headers"], locations: [{ path: "/a", snippets: ["gone"] }] },
			snippets,
		);
		assert.deepEqual(host.npm_snippets, {
			applied: ["headers"],
			missing: ["ghost", "gone"],
			unplaced: [],
			blocked: ["ghost"],
		});
		assert.equal(host.npm_snippets_blocked, true);
		assert.equal(host.advanced_config, "");
		assert.equal(host.npm_snippets_location, inc("headers", "location"));
		assert.equal(host.locations[0].advanced_config, undefined);
		assert.deepEqual(host.locations[0].npm_missing_snippets, ["gone"]);
	});

	it("marks only the enabled locations with an unknown snippet, without blocking the host", () => {
		const host = expandHostSnippets(
			{
				advanced_config: "",
				snippets: ["headers"],
				locations: [
					{ path: "/a", snippets: ["authelia", "gone"] },
					{ path: "/off", enabled: false, snippets: ["gone"] },
					{ path: "/b", snippets: ["authelia"] },
				],
			},
			snippets,
		);
		assert.equal(host.npm_snippets_blocked, false);
		assert.deepEqual(host.npm_snippets.blocked, []);
		assert.deepEqual(host.npm_snippets.missing, ["gone"]);
		assert.deepEqual(host.locations[0].npm_missing_snippets, ["gone"]);
		// the known one is still included (the location is a 503 stub anyway)
		assert.equal(host.locations[0].advanced_config, inc("authelia", "location"));
		assert.equal(host.locations[1].npm_missing_snippets, undefined);
		assert.equal(host.locations[2].npm_missing_snippets, undefined);
	});

	it("doesn't change the row it was given", () => {
		const row = { advanced_config: "", snippets: ["authelia"], locations: [{ path: "/a", snippets: ["headers"] }] };
		const copy = structuredClone(row);
		expandHostSnippets(row, snippets);
		assert.deepEqual(row, copy);
	});
});

describe("npm.snippets and npm.advanced_config labels", () => {
	const saved = process.env.NPM_LABEL_ADVANCED_CONFIG;
	afterEach(() => {
		if (saved === undefined) {
			delete process.env.NPM_LABEL_ADVANCED_CONFIG;
		} else {
			process.env.NPM_LABEL_ADVANCED_CONFIG = saved;
		}
	});

	it("splits npm.snippets into names and invalid entries", () => {
		assert.deepEqual(splitLabelSnippets(" Authelia, headers  headers,,bad/name x;y"), {
			names: ["authelia", "headers"],
			ignored: ["bad/name", "x;y"],
		});
		assert.deepEqual(splitLabelSnippets(undefined), { names: [], ignored: [] });
	});

	it("never reads the npm.advanced_config text while NPM_LABEL_ADVANCED_CONFIG is off", () => {
		delete process.env.NPM_LABEL_ADVANCED_CONFIG;
		assert.deepEqual(parseNpmLabels({ "npm.advanced_config": "client_max_body_size 1g;" }).advanced_config, {
			status: "disabled",
			text: null,
			directive: null,
		});
		process.env.NPM_LABEL_ADVANCED_CONFIG = "false";
		assert.equal(parseNpmLabels({ "npm.advanced_config": "x 1;" }).advanced_config.text, null);
		assert.equal(parseNpmLabels({}).advanced_config, null);
	});

	it("reads and checks it when NPM_LABEL_ADVANCED_CONFIG is on", () => {
		process.env.NPM_LABEL_ADVANCED_CONFIG = "true";
		assert.deepEqual(parseNpmLabels({ "npm.advanced_config": "  client_max_body_size 1g;\r\n" }).advanced_config, {
			status: "ok",
			text: "client_max_body_size 1g;",
			directive: null,
		});
		assert.deepEqual(parseNpmLabels({ "npm.advanced_config": "rewrite_by_lua_block { }" }).advanced_config, {
			status: "not_allowed",
			text: null,
			directive: "rewrite_by_lua_block",
		});
		assert.equal(parseNpmLabels({ "npm.advanced_config": "x".repeat(17000) }).advanced_config.status, "too_long");
	});

	const containers = () =>
		containersToCandidates(
			[
				{
					Id: "a".repeat(64),
					Names: ["/app"],
					Labels: {
						"npm.domain": "app.example.com",
						"npm.snippets": "authelia, nope, Bad!",
						"npm.advanced_config": "client_max_body_size 1g;",
					},
					State: "running",
					Ports: [{ PrivatePort: 80, Type: "tcp" }],
					NetworkSettings: { Networks: { npm_default: { IPAddress: "172.18.0.2" } } },
				},
			],
			{ networks: ["npm_default"] },
		);

	it("offers existing snippets and the checked config to admins only", () => {
		process.env.NPM_LABEL_ADVANCED_CONFIG = "true";
		const items = containers();
		const [admin] = applyLabelPolicy(items, { isAdmin: true, snippetNames: new Set(["authelia"]) });
		assert.deepEqual(admin.suggestion.snippets, ["authelia"]);
		assert.deepEqual(admin.suggestion.ignored_snippets, ["bad!", "nope"]);
		assert.equal(admin.suggestion.snippets_admin_only, false);
		assert.equal(admin.suggestion.advanced_config, "client_max_body_size 1g;");
		assert.equal(admin.suggestion.advanced_config_status, "ok");
		assert.equal("label_advanced_config" in admin.suggestion, false);

		const [user] = applyLabelPolicy(items, { isAdmin: false, snippetNames: new Set() });
		assert.deepEqual(user.suggestion.snippets, []);
		assert.deepEqual(user.suggestion.ignored_snippets, []);
		assert.equal(user.suggestion.snippets_admin_only, true);
		assert.equal(user.suggestion.advanced_config, null);
		assert.equal(user.suggestion.advanced_config_status, "admin_only");
		assert.equal("label_advanced_config" in user.suggestion, false);
		// the shared (cached) items are unchanged
		assert.ok(items[0].suggestion.label_advanced_config);
	});

	it("names the refused directive for admins only", () => {
		process.env.NPM_LABEL_ADVANCED_CONFIG = "true";
		const items = containersToCandidates(
			[
				{
					Id: "b".repeat(64),
					Names: ["/dav"],
					Labels: {
						"npm.domain": "dav.example.com",
						"npm.advanced_config": "location /u/ { alias /data/nginx/custom/; dav_methods PUT; }",
					},
					State: "running",
					Ports: [{ PrivatePort: 80, Type: "tcp" }],
					NetworkSettings: { Networks: { npm_default: { IPAddress: "172.18.0.3" } } },
				},
			],
			{ networks: ["npm_default"] },
		);
		const [admin] = applyLabelPolicy(items, { isAdmin: true, snippetNames: new Set() });
		assert.equal(admin.suggestion.advanced_config, null);
		assert.equal(admin.suggestion.advanced_config_status, "not_allowed");
		assert.equal(admin.suggestion.advanced_config_directive, "location");
		const [user] = applyLabelPolicy(items, { isAdmin: false, snippetNames: new Set() });
		assert.equal(user.suggestion.advanced_config_status, "not_allowed");
		assert.equal(user.suggestion.advanced_config_directive, null);
	});

	it("sends only that the label exists while the switch is off", () => {
		delete process.env.NPM_LABEL_ADVANCED_CONFIG;
		const [admin] = applyLabelPolicy(containers(), { isAdmin: true, snippetNames: new Set() });
		assert.equal(admin.suggestion.advanced_config, null);
		assert.equal(admin.suggestion.advanced_config_status, "disabled");
	});
});
