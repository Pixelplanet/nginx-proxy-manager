// Named nginx snippets without the database: names, the checks before a save, where the include lines go
// (lib/nginx-snippets.js), and what the npm.snippets / npm.advanced_config labels offer to whom
// (lib/upstream/docker.js, applyLabelPolicy() in lib/upstream/candidates.js).
import assert from "node:assert/strict";
import fs from "node:fs";
import { afterEach, describe, it } from "node:test";
import { createIncludeReader } from "../lib/nginx-includes.js";
import { preflightLocation, prepareLocation } from "../lib/nginx-locations.js";
import {
	ASSET_CACHE_PATH,
	advancedDefinesLocation,
	checkLabelAdvancedConfig,
	checkLocationAccessListChange,
	checkLocationSnippetChange,
	checkServerLocationShadowing,
	checkServerPartLocations,
	checkSnippetPart,
	expandHostSnippets,
	isValidSnippetName,
	LABEL_DIRECTIVES,
	locationKey,
	locationKind,
	nginxLocation,
	normaliseSnippetList,
	regexLiteralPrefix,
	SNIPPETS_GUARD_MARKER,
	sameSnippetList,
	serverPartLocations,
	snippetNamesOfHost,
	splitLabelSnippets,
} from "../lib/nginx-snippets.js";
import { applyLabelPolicy } from "../lib/upstream/candidates.js";
import { containersToCandidates, parseNpmLabels } from "../lib/upstream/docker.js";
import utils from "../lib/utils.js";

const SERVER =
	"location ^~ /internal/authelia/authz {\n  internal;\n  proxy_pass http://authelia:9091/api/authz/auth-request;\n}";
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

	it("limits a part to 64 KiB of UTF-8, not to 65536 characters", () => {
		assert.equal(checkSnippetPart(`#${"x".repeat(64 * 1024 - 1)}`), null);
		assert.equal(checkSnippetPart(`#${"x".repeat(64 * 1024)}`).code, "too_long");
		// 30000 characters, 90000 bytes: more than a MySQL TEXT column holds
		assert.equal(checkSnippetPart(`# ${"€".repeat(30000)}`).code, "too_long");
		assert.equal(checkSnippetPart(`# ${"€".repeat(21000)}`), null);
	});
});

describe("locations of a server part", () => {
	const refused = (text, includes) => checkSnippetPart(text, "server", includes);

	it("reads a location's modifier as nginx does", () => {
		for (const [args, kind] of [
			[["/x"], "prefix"],
			[['"/x y"'], "prefix"],
			[["^~", "/x"], "noregex"],
			[["^~/x"], "noregex"],
			[["=", "/x"], "exact"],
			[["=/x"], "exact"],
			[["~", "^/x"], "regex"],
			[["~*", "\\.js$"], "regex"],
			[["~^/x"], "regex"],
			[["~*\\.js$"], "regex"],
			[["@named"], "named"],
			[["^", "/x"], "invalid"],
			[[], "invalid"],
			[["=", "/x", "y"], "invalid"],
		]) {
			assert.equal(locationKind(args), kind, args.join(" "));
		}
	});

	it("refuses plain prefix and regex locations: a regex location of the host could catch their requests", () => {
		const plain = refused("location /internal/authelia/authz {\n  internal;\n  proxy_pass http://a:9091;\n}");
		assert.equal(plain.code, "location_modifier");
		assert.equal(plain.detail, "location /internal/authelia/authz");
		assert.match(plain.reason, /\^~ or =/);
		for (const [text, detail] of [
			["location ~ ^/internal/ { internal; }", "location ~ ^/internal/"],
			["location ~*\\.js$ { internal; }", "location ~*\\.js$"],
			['location "~" "^/x" { }', "location ~ ^/x"],
			['location "/x" { }', "location /x"],
			["client_max_body_size 1m;\nlocation = /ok { }\nlocation /bad { }", "location /bad"],
		]) {
			const problem = refused(text);
			assert.equal(problem?.code, "location_modifier", text);
			assert.equal(problem.detail, detail, text);
		}
	});

	it("accepts ^~, = and named locations, and leaves location parts alone", () => {
		for (const text of [
			SERVER,
			"location ^~/internal { internal; }",
			"location = /internal/auth { internal; }",
			"location =/internal/auth { internal; }",
			'location "^~" /x { }',
			"location @goauthentik_proxy_signin { return 302 /x; }",
			"client_max_body_size 1m; # location /x { }",
			"add_header X-Location location;",
			"",
		]) {
			assert.equal(refused(text), null, text);
		}
		assert.equal(checkSnippetPart("location /x { }", "location"), null);
		assert.equal(checkSnippetPart("location /x { }"), null);
	});

	it("checks the server-level locations only: those nested in a ^~ location are covered by it", () => {
		assert.equal(
			refused("location ^~ /internal {\n  location /internal/authz { internal; }\n  location ~ x$ { }\n}"),
			null,
		);
		assert.equal(
			refused("location /internal {\n  location ^~ /internal/authz { internal; }\n}").detail,
			"location /internal",
		);
	});

	it("checks the locations of the files the part includes (server level as well)", () => {
		const files = {
			"/data/nginx/custom/sso.conf": "location /internal/sso { internal; }\n",
			"/data/nginx/custom/ok.conf":
				"location ^~ /internal/ok { internal; }\ninclude /data/nginx/custom/deep.conf;",
			"/data/nginx/custom/deep.conf": "location ~ ^/deep { }",
		};
		const includes = createIncludeReader({
			readFile: (file) => {
				if (!(file in files)) {
					throw Object.assign(new Error("missing"), { code: "ENOENT" });
				}
				return files[file];
			},
		});
		const one = refused("include /data/nginx/custom/sso.conf;", includes);
		assert.equal(one.code, "location_modifier");
		assert.equal(one.detail, "location /internal/sso");
		assert.match(one.reason, /in \/data\/nginx\/custom\/sso\.conf/);
		assert.equal(refused("include /data/nginx/custom/ok.conf;", includes).detail, "location ~ ^/deep");
		// without a reader (or when the file can't be read: nginx -t fails) included files aren't checked
		assert.equal(refused("include /data/nginx/custom/sso.conf;"), null);
		assert.equal(checkServerPartLocations("include /data/nginx/custom/none.conf;", includes), null);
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
			"proxy_hide_header X-Powered-By;",
			"proxy_pass_header Server;",
			'add_header X-Frame-Options "SAMEORIGIN" always;',
			'more_set_headers "Server: x";',
			"more_clear_headers X-Powered-By;",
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
		assert.equal(LABEL_DIRECTIVES.size, 27);
	});

	it("refuses request headers to the upstream: they are what an auth snippet sets (Remote-User: admin, alice)", () => {
		for (const [text, directive] of [
			["proxy_set_header Remote-User admin;", "proxy_set_header"],
			["proxy_set_header Remote-Groups admins;", "proxy_set_header"],
			['more_set_input_headers "Remote-User: admin";', "more_set_input_headers"],
			["more_clear_input_headers Remote-User;", "more_clear_input_headers"],
			["client_max_body_size 5m;\nproxy_set_header X-A 1;", "proxy_set_header"],
		]) {
			assert.deepEqual(
				{ code: checkLabelAdvancedConfig(text).code, directive: checkLabelAdvancedConfig(text).directive },
				{ code: "not_allowed", directive },
				text,
			);
		}
		// response headers stay allowed
		assert.equal(
			checkLabelAdvancedConfig('add_header X-Frame-Options "DENY";\nmore_set_headers "X-A: 1";').code,
			null,
		);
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
			["add_header X 1;\nlocation /a { }", "location"],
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

describe("locations of a host for users who aren't admins", () => {
	const auth = (path, extra = {}) => ({ path, snippets: ["authelia"], ...extra });
	const plain = (path, extra = {}) => ({ path, snippets: [], ...extra });
	const check = (incoming, saved) => checkLocationSnippetChange(structuredClone(incoming), saved);

	it("tells locations apart as nginx does", () => {
		assert.equal(locationKey("/admin"), locationKey("^~ /admin"));
		assert.equal(locationKey("/admin"), locationKey('  "/admin" '));
		assert.equal(locationKey("^~  /admin"), locationKey("^~ /admin"));
		assert.notEqual(locationKey("/admin"), locationKey("/admin/"));
		assert.notEqual(locationKey("/admin"), locationKey("= /admin"));
		assert.notEqual(locationKey("~ ^/admin"), locationKey("~* ^/admin"));
		assert.notEqual(locationKey("@x"), locationKey("/x"));
	});

	it("keeps a location's snippets across a modifier change and when they are omitted", () => {
		assert.equal(check([auth("^~ /admin")], [auth("/admin")]), null);
		const incoming = [{ path: "^~ /admin" }, { path: "/b" }];
		assert.equal(checkLocationSnippetChange(incoming, [auth("/admin")]), null);
		assert.deepEqual(incoming[0].snippets, ["authelia"]);
		assert.deepEqual(incoming[1].snippets, []);
		// other fields may change
		assert.equal(check([auth("/admin", { forward_port: 9 })], [auth("/admin", { forward_port: 8 })]), null);
		assert.equal(check([plain("/a"), auth("/admin")], [auth("/admin"), plain("/a")]), null);
	});

	it("refuses taking snippets off, deleting, renaming or switching off a location with snippets", () => {
		assert.equal(check([plain("^~ /admin")], [auth("/admin")]), "changed");
		assert.equal(check([plain("/admin/")], [auth("/admin")]), "removed");
		assert.equal(check([auth("/admin/")], [auth("/admin")]), "changed");
		assert.equal(check([], [auth("/admin")]), "removed");
		assert.equal(check([plain("= /admin")], [auth("/admin")]), "removed");
		assert.equal(check([auth("/admin", { enabled: false })], [auth("/admin")]), "disabled");
		// a location switched off by an admin may stay off
		assert.equal(check([auth("/admin", { enabled: false })], [auth("/admin", { enabled: false })]), null);
	});

	it("refuses moving snippets to another location or adding them", () => {
		assert.equal(check([plain("/admin"), auth("/b")], [auth("/admin"), plain("/b")]), "changed");
		assert.equal(check([plain("/admin"), plain("/b", { snippets: ["authelia"] })], [auth("/admin")]), "changed");
		assert.equal(check([plain("/b", { snippets: ["x"] })], []), "changed");
	});

	it("refuses new locations that take requests away from a protected prefix location", () => {
		const saved = [auth("/admin"), plain("/blog")];
		for (const path of ["~ ^/admin", "~* \\.php$", "/admin/x", "^~ /admin/x", "/adminx", "= /admin"]) {
			assert.equal(check([...saved, plain(path)], saved), "shadowed", path);
		}
		// a renamed unprotected location is new as well
		assert.equal(check([auth("/admin"), plain("/admin/blog")], saved), "shadowed");
		// switching on a location that was off counts as new
		const off = [auth("/admin"), plain("/admin/x", { enabled: false })];
		assert.equal(check([auth("/admin"), plain("/admin/x")], off), "shadowed");
		for (const path of ["/shop", "^~ /static", "= /", "@fallback"]) {
			assert.equal(check([...saved, plain(path)], saved), null, path);
		}
		// added switched off: not rendered
		assert.equal(check([...saved, plain("~ ^/", { enabled: false })], saved), null);
		// a protected location at / covers every prefix
		assert.equal(check([auth("/"), plain("/x")], [auth("/")]), "shadowed");
		// nothing protected: anything goes
		assert.equal(check([plain("/a"), plain("~ ^/")], [plain("/a")]), null);
	});

	it("keeps a protected regex location first among the regex ones", () => {
		const saved = [plain("~ ^/api"), auth("~ ^/admin"), plain("/x")];
		assert.equal(check(saved, saved), null);
		assert.equal(check([...saved, plain("/y")], saved), "shadowed");
		assert.equal(check([...saved, plain("@named")], saved), null);
		assert.equal(check([saved[1], saved[0], saved[2]], saved), "shadowed");
		assert.equal(check([saved[0], saved[1], plain("^~ /x")], saved), "shadowed");
		assert.equal(check([saved[2], saved[0], saved[1]], saved), null);
	});
});

describe("locations of the snippets' server parts", () => {
	const authelia = serverPartLocations(SERVER);
	const authentik = serverPartLocations(
		"location /outpost.goauthentik.io {\n  proxy_pass http://ak:9000;\n}\nlocation @goauthentik_proxy_signin {\n  return 302 /x;\n}",
	);
	const check = (incoming, saved, server) => checkServerLocationShadowing(structuredClone(incoming), saved, server);
	const plain = (path, extra = {}) => ({ path, ...extra });

	it("reads the top-level locations of a server part", () => {
		assert.deepEqual(
			authelia.map((p) => p.normalised),
			["^~ /internal/authelia/authz"],
		);
		assert.deepEqual(
			authentik.map((p) => p.normalised),
			["/outpost.goauthentik.io", "@goauthentik_proxy_signin"],
		);
		assert.deepEqual(serverPartLocations("client_max_body_size 1m;"), []);
	});

	it("refuses new locations that catch requests to them, for users who aren't admins", () => {
		for (const path of ["~ ^/", "~* \\.io/", "= /internal/authelia/authz", "/internal/authelia/authz/x"]) {
			assert.equal(check([plain(path)], [], authelia), "shadowed", path);
		}
		for (const path of ["/outpost.goauthentik.io/auth", "^~ /outpost.goauthentik.io/auth/nginx"]) {
			assert.equal(check([plain(path)], [], authentik), "shadowed", path);
		}
		for (const path of ["/", "= /", "^~ /", "/internal", "^~ /internal", "/api", "@fallback"]) {
			assert.equal(check([plain(path)], [], authelia), null, path);
		}
		// kept, switched off, or nothing to protect
		assert.equal(check([plain("~ ^/")], [plain("~ ^/")], authelia), null);
		assert.equal(check([plain("~ ^/", { enabled: false })], [], authelia), null);
		assert.equal(check([plain("~ ^/")], [plain("~ ^/", { enabled: false })], authelia), "shadowed");
		assert.equal(check([plain("~ ^/")], [], []), null);
		assert.equal(check([plain("~ ^/")], [], serverPartLocations("location @x { return 200; }")), null);
	});

	it("refuses exact and ^~ locations next to a regex location of a server part", () => {
		const regex = serverPartLocations("location ~ ^/internal/ { internal; }");
		assert.equal(check([plain("= /x")], [], regex), "shadowed");
		assert.equal(check([plain("^~ /x")], [], regex), "shadowed");
		assert.equal(check([plain("^~ /x")], [plain("/x")], regex), "shadowed");
		assert.equal(check([plain("/x")], [], regex), null);
	});
});

describe("location paths as nginx reads them (quoted modifiers)", () => {
	const kindOf = (path) => {
		const p = nginxLocation(path);
		return `${p.kind} ${p.uri}`;
	};

	it("takes the modifier from a single quoted argument, as ngx_http_core_location() does", () => {
		for (const [path, expected] of [
			['"~^/admin"', "regex ^/admin"],
			["'~^/admin'", "regex ^/admin"],
			['"~*^/admin"', "regex ^/admin"],
			['"=/internal/authelia/authz"', "exact /internal/authelia/authz"],
			['"^~/admin/"', "noregex /admin/"],
			['"@named"', "named @named"],
			['"/admin"', "prefix /admin"],
			['"= /x"', "exact  /x"],
			['"=" /x', "exact /x"],
			['"^~" "/x"', "noregex /x"],
			['"~" "^/a b"', "regex ^/a b"],
			['= "/x"', "exact /x"],
			["=/x", "exact /x"],
			["^~/x", "noregex /x"],
			["~^/x", "regex ^/x"],
			["~*\\.php$", "regex \\.php$"],
			["~ ^/x", "regex ^/x"],
			["/x", "prefix /x"],
			// nginx keeps a backslash before anything but a quote, a backslash, t, r and n
			['"\\=/x"', "prefix \\=/x"],
		]) {
			assert.equal(kindOf(path), expected, path);
		}
		assert.equal(nginxLocation('"~*^/a"').caseless, true);
		assert.equal(nginxLocation('"~^/a"').caseless, false);
		for (const path of ["", "x y z", "!= /x"]) {
			assert.equal(nginxLocation(path).kind, "invalid", path);
		}
	});

	it("tells locations apart by what nginx sees, quoted or not", () => {
		assert.equal(locationKey('"=/x"'), locationKey("= /x"));
		assert.equal(locationKey('"^~/x"'), locationKey("/x"));
		assert.equal(locationKey('"~^/admin"'), locationKey("~ ^/admin"));
		assert.equal(locationKey('"@x"'), locationKey("@x"));
		assert.notEqual(locationKey('"=/x"'), locationKey("/x"));
		assert.notEqual(locationKey('"~^/admin"'), locationKey("/admin"));
	});

	it("refuses quoted regex, exact and ^~ locations that take requests away from a location with snippets", () => {
		const saved = [{ path: "/admin", snippets: ["authelia"] }];
		for (const path of ['"^~/admin/"', '"~^/admin"', '"~*^/admin"', '"=/admin"', '"/admin/x"', "'^~/admin/x'"]) {
			assert.equal(
				checkLocationSnippetChange([{ path: "/admin" }, { path }], structuredClone(saved)),
				"shadowed",
				path,
			);
		}
		// renaming the protected location by quoting it is still the same location
		assert.equal(checkLocationSnippetChange([{ path: '"/admin"' }], structuredClone(saved)), null);
		assert.equal(checkLocationSnippetChange([{ path: '"^~/admin"' }], structuredClone(saved)), null);
	});

	it("refuses quoted locations that catch the requests to a server part's location", () => {
		const authelia = serverPartLocations(SERVER);
		for (const path of [
			'"=/internal/authelia/authz"',
			'"^~/internal/authelia/authz/"',
			'"~^/"',
			'"/internal/authelia/authz/x"',
		]) {
			assert.equal(checkServerLocationShadowing([{ path }], [], authelia), "shadowed", path);
		}
		assert.equal(checkServerLocationShadowing([{ path: '"/api"' }], [], authelia), null);
	});

	it("reads the literal start of anchored regexes", () => {
		assert.equal(regexLiteralPrefix(nginxLocation("~ ^/admin/(.*)$")), "/admin/");
		assert.equal(regexLiteralPrefix(nginxLocation("~* ^/Admin")), "/admin");
		assert.equal(regexLiteralPrefix(nginxLocation("~ ^/admins?")), "/admin");
		assert.equal(regexLiteralPrefix(nginxLocation("~ ^\\/a\\.b")), "/a.b");
		assert.equal(regexLiteralPrefix(nginxLocation("~ ^/a|/b")), null);
		assert.equal(regexLiteralPrefix(nginxLocation("~ /admin")), null);
		assert.equal(regexLiteralPrefix(nginxLocation("~ ^\\d")), null);
		assert.equal(regexLiteralPrefix(nginxLocation(ASSET_CACHE_PATH)), null);
	});
});

describe("render-time snippet enforcement (findSnippetConflicts)", () => {
	const loc = (path, extra = {}) => ({
		path,
		forward_scheme: "http",
		forward_host: "app",
		forward_port: 80,
		...extra,
	});
	const expand = (host) =>
		expandHostSnippets({ advanced_config: "", snippets: [], caching_enabled: false, ...host }, snippets);
	const reasons = (host) => host.npm_snippets.shadowed.map((c) => `${c.reason} ${c.path} <- ${c.by}`);
	const stateOf = (host, index) => preflightLocation(prepareLocation(host.locations[index]));

	it("quarantines a quoted ^~ or regex location next to a location with snippets (rv2 N1)", () => {
		for (const path of ['"^~/admin/"', '"~^/admin"', "~ ^/admin", "/admin/x", "= /admin", '"=/admin/x"']) {
			const host = expand({ locations: [loc("/admin", { snippets: ["authelia"] }), loc(path)] });
			assert.deepEqual(reasons(host), [`location ${path} <- /admin`], path);
			assert.equal(host.npm_snippets_blocked, false);
			const state = stateOf(host, 1);
			assert.equal(state.status, "quarantined");
			assert.equal(state.code, "snippet_conflict");
			assert.equal(state.stub, true);
			assert.deepEqual(state.params, { path: "/admin" });
			assert.equal(stateOf(host, 0), null);
		}
	});

	it("leaves out a location that catches the auth subrequest, whoever saved it (rv2 N1b/N1d, rv4)", () => {
		for (const path of [
			'"=/internal/authelia/authz"',
			"= /internal/authelia/authz",
			'"^~/internal/authelia/authz/"',
			"/internal/authelia/authz/x",
		]) {
			// on a host with the snippet, and on a location with it
			for (const host of [
				expand({ snippets: ["authelia"], locations: [loc("/api"), loc(path)] }),
				expand({ locations: [loc("/admin", { snippets: ["authelia"] }), loc(path)] }),
			]) {
				assert.deepEqual(
					reasons(host),
					[`server_location ${path} <- location ^~ /internal/authelia/authz`],
					path,
				);
				const state = stateOf(host, 1);
				assert.equal(state.code, "snippet_conflict");
				// not even a 503 stub: it would catch the subrequest too
				assert.equal(state.stub, false);
			}
		}
		// a location planted before the admin added the snippet to the host (rv4 p4)
		const planted = expand({ snippets: ["authelia"], locations: [loc("= /internal/authelia/authz")] });
		assert.equal(stateOf(planted, 0).code, "snippet_conflict");
	});

	it("keeps what can't take requests away", () => {
		for (const locations of [
			// a regex location can't catch a ^~ location of the server part, and every location has the host's snippets
			[loc("~ ^/"), loc("/api")],
			[loc("/internal"), loc("^~ /internal/authelia")],
			[loc("@fallback"), loc("= /")],
		]) {
			const host = expand({ snippets: ["authelia"], caching_enabled: true, locations });
			assert.deepEqual(reasons(host), [], locations.map((l) => l.path).join(","));
		}
		// a location with the same snippets may take requests away
		const same = expand({
			locations: [
				loc("/admin", { snippets: ["authelia"] }),
				loc("/admin/x", { snippets: ["authelia", "headers"] }),
			],
		});
		assert.deepEqual(reasons(same), []);
		// shorter prefixes, other paths, disabled locations
		const other = expand({
			locations: [
				loc("/admin", { snippets: ["authelia"] }),
				loc("/"),
				loc("/adm"),
				loc("/api"),
				loc("= /api"),
				loc("/admin/x", { enabled: false }),
			],
		});
		assert.deepEqual(reasons(other), []);
		// the protected prefix location has its own nested asset location: the host's asset cache doesn't catch it
		const cached = expand({ caching_enabled: true, locations: [loc("/admin", { snippets: ["authelia"] })] });
		assert.deepEqual(reasons(cached), []);
		// a ^~ location stops the regex search
		const noregex = expand({ locations: [loc("^~ /admin", { snippets: ["authelia"] }), loc("~ ^/admin")] });
		assert.deepEqual(reasons(noregex), []);
	});

	it("checks a regex location with snippets of its own against everything that nginx tries first", () => {
		const protectedRegex = loc("~ ^/admin", { snippets: ["authelia"] });
		const conflicts = (others, extra = {}) =>
			reasons(expand({ locations: [...others.before, protectedRegex, ...others.after], ...extra }));
		assert.deepEqual(conflicts({ before: [loc("~ ^/")], after: [] }), ["location ~ ^/ <- ~ ^/admin"]);
		assert.deepEqual(conflicts({ before: [], after: [loc("~ ^/")] }), []);
		assert.deepEqual(conflicts({ before: [], after: [loc("= /admin/x")] }), ["location = /admin/x <- ~ ^/admin"]);
		assert.deepEqual(conflicts({ before: [], after: [loc("^~ /ad")] }), ["location ^~ /ad <- ~ ^/admin"]);
		// can't match: other literal start
		assert.deepEqual(conflicts({ before: [loc("~ ^/api")], after: [loc("= /api"), loc("^~ /api")] }), []);
		// a plain prefix location only wins with its nested asset location
		assert.deepEqual(conflicts({ before: [], after: [loc("/admin/x")] }), []);
		// Cache Assets: the host's asset location comes first, the whole host is blocked
		const cached = expand({ caching_enabled: true, locations: [protectedRegex] });
		assert.deepEqual(reasons(cached), [`asset_cache ${ASSET_CACHE_PATH} <- ~ ^/admin`]);
		assert.equal(cached.npm_snippets_blocked, true);
		assert.deepEqual(cached.npm_snippets.blocked, ["authelia"]);
		assert.equal(stateOf(cached, 0), null);
	});

	it("blocks the host for a location of its advanced config that takes requests from a location snippet (rv6 T2)", () => {
		const protectedAdmin = loc("/admin", { snippets: ["authelia"] });
		for (const [advanced, path] of [
			["location ~ ^/admin/x {\n  proxy_pass http://app:80;\n}", "~ ^/admin/x"],
			['location "~*^/ADMIN" { return 204; }', "~* ^/ADMIN"],
			["location ^~ /admin/api { proxy_pass http://app:80; }", "^~ /admin/api"],
			["location = /admin { return 204; }", "= /admin"],
			["location /adminx { return 204; }", "/adminx"],
		]) {
			const host = expand({ advanced_config: advanced, locations: [protectedAdmin] });
			assert.deepEqual(reasons(host), [`advanced_config ${path} <- /admin`], advanced);
			assert.equal(host.npm_snippets_blocked, true, advanced);
			assert.deepEqual(host.npm_snippets.blocked, ["authelia"]);
		}
		// one that catches the auth subrequest
		const subrequest = expand({
			advanced_config: "location = /internal/authelia/authz { return 200; }",
			locations: [protectedAdmin],
		});
		assert.deepEqual(reasons(subrequest), [
			"advanced_config = /internal/authelia/authz <- location ^~ /internal/authelia/authz",
		]);
		assert.equal(subrequest.npm_snippets_blocked, true);
		// nested locations count only through their parent; other paths and named locations are fine
		for (const advanced of [
			"location /public { location ~ ^/admin { return 204; } }",
			"location ~ ^/api { return 204; }",
			"location @x { return 204; }",
			"location /adm { return 204; }",
		]) {
			const host = expand({ advanced_config: advanced, locations: [protectedAdmin] });
			assert.deepEqual(reasons(host), [], advanced);
			assert.equal(host.npm_snippets_blocked, false, advanced);
		}
		// a protected regex location: the advanced config's regex locations come first
		const regex = expand({
			advanced_config: "location ~ ^/ { return 204; }",
			locations: [loc("~ ^/admin", { snippets: ["authelia"] })],
		});
		assert.deepEqual(reasons(regex), ["advanced_config ~ ^/ <- ~ ^/admin"]);
	});

	it("reads the locations of the files the advanced config includes", () => {
		const io = {
			readFile: (p) => {
				if (p === "/data/nginx/custom/locs.conf") {
					return "location ~ ^/admin/hidden { proxy_pass http://app:80; }\n";
				}
				throw new Error("ENOENT");
			},
			readdir: () => [],
		};
		const host = expandHostSnippets(
			{
				advanced_config: "include /data/nginx/custom/locs.conf;",
				snippets: [],
				caching_enabled: false,
				locations: [loc("/admin", { snippets: ["authelia"] })],
			},
			snippets,
			{ includes: createIncludeReader(io) },
		);
		assert.deepEqual(reasons(host), ["advanced_config ~ ^/admin/hidden <- /admin"]);
		assert.equal(host.npm_snippets_blocked, true);
	});

	it("blocks the host for a snippet's server part location that takes requests from a location snippet (rv6 T3)", () => {
		const more = new Map([
			...snippets,
			[
				"apipass",
				{
					name: "apipass",
					server_config: "location ^~ /admin/api { proxy_pass http://app:80; }",
					location_config: "",
				},
			],
			[
				"catch",
				{
					name: "catch",
					server_config: "location = /internal/authelia/authz { return 200; }",
					location_config: "",
				},
			],
			[
				"outpost",
				{
					name: "outpost",
					server_config: "location ^~ /outpost.goauthentik.io { proxy_pass http://ak:9000; }",
					location_config: "auth_request /outpost.goauthentik.io/auth/nginx;",
				},
			],
		]);
		const run = (host) =>
			expandHostSnippets({ advanced_config: "", snippets: [], caching_enabled: false, ...host }, more);
		const protectedAdmin = loc("/admin", { snippets: ["authelia"] });
		for (const host of [
			run({ snippets: ["apipass"], locations: [protectedAdmin] }),
			run({ locations: [protectedAdmin, loc("/b", { snippets: ["apipass"] })] }),
		]) {
			assert.deepEqual(reasons(host), ["server_part ^~ /admin/api <- /admin"]);
			assert.equal(host.npm_snippets_blocked, true);
			assert.deepEqual(host.npm_snippets.blocked, ["authelia"]);
		}
		// a server part location that catches another snippet's internal location
		const caught = run({ snippets: ["catch"], locations: [protectedAdmin] });
		assert.deepEqual(reasons(caught), [
			"server_part = /internal/authelia/authz <- location ^~ /internal/authelia/authz",
		]);
		assert.deepEqual(caught.npm_snippets.blocked, ["authelia"]);
		// the snippet's own server part location next to its location part (Authentik on /): part of the snippet
		const own = run({ locations: [loc("/", { snippets: ["outpost"] })] });
		assert.deepEqual(reasons(own), []);
		assert.equal(own.npm_snippets_blocked, false);
		// but another location snippet on / is bypassed by it
		const other = run({ snippets: ["apipass"], locations: [loc("/", { snippets: ["outpost"] })] });
		assert.deepEqual(reasons(other), ["server_part ^~ /admin/api <- /"]);
	});

	it("stubs a custom location within the ACME challenge path on hosts with snippets (rv6 T1)", () => {
		for (const path of [
			"/.well-known/acme-challenge/x",
			"= /.well-known/acme-challenge/x",
			'"^~/.well-known/acme-challenge/a/"',
		]) {
			for (const host of [
				expand({ snippets: ["authelia"], locations: [loc(path)] }),
				expand({ locations: [loc("/admin", { snippets: ["authelia"] }), loc(path)] }),
			]) {
				const index = host.locations.length - 1;
				assert.deepEqual(reasons(host), [`acme_challenge ${path} <- ^~ /.well-known/acme-challenge/`], path);
				assert.equal(stateOf(host, index).code, "snippet_conflict");
				assert.equal(stateOf(host, index).stub, true);
				assert.equal(host.npm_snippets_blocked, false);
			}
		}
		// shorter paths lose to NPM's challenge location, regex ones too; hosts without snippets aren't checked
		for (const path of ["/.well-known/acme-challenge", "/.well-known", "~ ^/.well-known/acme-challenge/"]) {
			assert.deepEqual(reasons(expand({ snippets: ["authelia"], locations: [loc(path)] })), [], path);
		}
		assert.deepEqual(reasons(expand({ locations: [loc("/.well-known/acme-challenge/x")] })), []);
	});

	it("doesn't check hosts without snippets", () => {
		const host = expand({ locations: [loc("/admin"), loc("~ ^/")] });
		assert.deepEqual(host.npm_snippets.shadowed, []);
		assert.equal(host.npm_snippets_guard, "");
	});

	it("marks the config of a host with snippets and makes access lists satisfy all where snippets apply", () => {
		const host = expand({
			locations: [
				loc("/admin", { snippets: ["authelia"] }),
				loc("/open"),
				loc("/off", { enabled: false, snippets: ["gone"] }),
			],
		});
		assert.equal(host.npm_snippets_guard, SNIPPETS_GUARD_MARKER);
		assert.equal(host.npm_snippets_satisfy_all, false);
		assert.equal(host.locations[0].npm_snippets_satisfy_all, true);
		assert.equal(host.locations[1].npm_snippets_satisfy_all, undefined);
		const onHost = expand({ snippets: ["authelia"], locations: [loc("/open")] });
		assert.equal(onHost.npm_snippets_satisfy_all, true);
		assert.equal(onHost.locations[0].npm_snippets_satisfy_all, true);
		// a snippet without a location part sets no auth
		assert.equal(expand({ snippets: ["server-only"], locations: [] }).npm_snippets_satisfy_all, false);
	});
});

describe("access lists where snippets apply (_access.conf)", () => {
	const engine = utils.getRenderEngine();
	const template = fs.readFileSync(new URL("../templates/_access.conf", import.meta.url), "utf8");
	const render = (ctx) =>
		engine.parseAndRender(template, {
			access_list_id: 3,
			access_list: {
				satisfy_any: true,
				pass_auth: false,
				items: [],
				clients: [{ address: "all", directive: "allow" }],
			},
			...ctx,
		});
	const satisfy = (text) => text.match(/^\s*satisfy \w+;/gm).map((l) => l.trim());

	it("renders satisfy all instead of satisfy any (rv3 N3): the list can only restrict further", async () => {
		assert.deepEqual(satisfy(await render({})), ["satisfy any;"]);
		assert.deepEqual(satisfy(await render({ npm_snippets_satisfy_all: true })), ["satisfy all;"]);
		assert.deepEqual(
			satisfy(
				await render({
					npm_snippets_satisfy_all: true,
					access_list: { satisfy_any: false, items: [], clients: [] },
				}),
			),
			["satisfy all;"],
		);
	});

	it("keeps a non-admin's location access lists on hosts and locations with snippets", () => {
		const saved = [
			{ path: "/admin", snippets: ["authelia"], access_list_id: 2 },
			{ path: "/open", access_list_id: 0 },
		];
		const check = (incoming, hostSnippets = false) =>
			checkLocationAccessListChange(incoming, structuredClone(saved), hostSnippets);
		assert.equal(check([{ path: "/admin", access_list_id: 5 }, { path: "/open" }]), true);
		assert.equal(check([{ path: '"/admin"', access_list_id: 0 }]), true);
		assert.equal(
			check([
				{ path: "/admin", access_list_id: 2 },
				{ path: "/open", access_list_id: 5 },
			]),
			false,
		);
		assert.equal(
			check(
				[
					{ path: "/admin", access_list_id: 2 },
					{ path: "/open", access_list_id: 5 },
				],
				true,
			),
			true,
		);
		// omitted: kept
		const incoming = [{ path: "/admin" }];
		assert.equal(checkLocationAccessListChange(incoming, structuredClone(saved), false), false);
		assert.equal(incoming[0].access_list_id, 2);
		// a new location may get any list
		assert.equal(check([{ path: "/new", access_list_id: 5 }], true), false);
	});
});

describe("whether a host's advanced config defines a location", () => {
	it("finds location blocks, also nested and in included files", () => {
		assert.equal(advancedDefinesLocation(""), false);
		assert.equal(advancedDefinesLocation("client_max_body_size 1m; # location / {"), false);
		assert.equal(advancedDefinesLocation("add_header X location;"), false);
		assert.equal(advancedDefinesLocation("location /a { return 200; }"), true);
		assert.equal(advancedDefinesLocation("location ~ ^/ { }"), true);
		assert.equal(advancedDefinesLocation("if ($x) { set $a 1; }\nlocation @n { }"), true);
		const includes = {
			scan: (text) => ({ directives: new Set(text.includes("locs") ? ["location"] : ["add_header"]) }),
		};
		assert.equal(advancedDefinesLocation("include /data/nginx/custom/locs.conf;", includes), true);
		assert.equal(advancedDefinesLocation("include /data/nginx/custom/headers.conf;", includes), false);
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
			refused: [],
			blocked: [],
			shadowed: [],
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

	it("puts the host's location parts into every location of the host, before the location's own", () => {
		const host = expandHostSnippets(
			{
				snippets: ["authelia", "server-only"],
				locations: [
					{ path: " / ", advanced_config: "", snippets: ["headers", "authelia"] },
					{ path: "/api", advanced_config: "proxy_set_header X 1;" },
					{ path: "~ ^/", snippets: [] },
					{ path: "= /exact" },
					{ path: "@named" },
					{ path: "/off", enabled: false },
				],
			},
			snippets,
		);
		const auth = inc("authelia", "location");
		// the generated location / and the host's asset location, when they are rendered
		assert.equal(host.npm_snippets_location, auth);
		assert.equal(host.locations[0].advanced_config, `${auth}\n${inc("headers", "location")}`);
		assert.equal(host.locations[1].advanced_config, `proxy_set_header X 1;\n${auth}`);
		for (const index of [2, 3, 4, 5]) {
			assert.equal(host.locations[index].advanced_config, auth, host.locations[index].path);
		}
		assert.deepEqual(host.npm_snippets.unplaced, []);
		assert.equal(host.npm_snippets_blocked, false);
	});

	it("blocks the host when its advanced config defines a location the host's snippets can't cover", () => {
		const host = expandHostSnippets(
			{ advanced_config: "location /x { return 200; }", snippets: ["authelia"], locations: [{ path: "/" }] },
			snippets,
			{
				advancedHasLocation: true,
			},
		);
		assert.deepEqual(host.npm_snippets.unplaced, ["authelia"]);
		// not served without it
		assert.deepEqual(host.npm_snippets.blocked, ["authelia"]);
		assert.equal(host.npm_snippets_blocked, true);
		// the server part still applies
		assert.ok(host.advanced_config.includes(inc("authelia", "server")));
		// a snippet without a location part has nothing to cover
		const serverOnly = expandHostSnippets(
			{ advanced_config: "location / { return 200; }", snippets: ["server-only"] },
			snippets,
			{ advancedHasLocation: true },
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
			refused: [],
			blocked: ["ghost"],
			shadowed: [],
		});
		assert.equal(host.npm_snippets_blocked, true);
		assert.equal(host.advanced_config, "");
		assert.equal(host.npm_snippets_location, inc("headers", "location"));
		assert.equal(host.locations[0].advanced_config, inc("headers", "location"));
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
		// the known ones are still included (the location is a 503 stub anyway)
		assert.equal(
			host.locations[0].advanced_config,
			`${inc("headers", "location")}\n${inc("authelia", "location")}`,
		);
		assert.equal(host.locations[1].npm_missing_snippets, undefined);
		assert.equal(host.locations[2].npm_missing_snippets, undefined);
	});

	it("blocks every host that uses a snippet whose server part has a plain prefix location (saved before it was refused)", () => {
		const legacy = new Map([
			...snippets,
			[
				"legacy",
				{
					name: "legacy",
					server_config: "location /internal/legacy { internal; proxy_pass http://a:9091; }",
					location_config: "auth_request /internal/legacy;",
				},
			],
		]);
		const onHost = expandHostSnippets(
			{ advanced_config: "", snippets: ["legacy", "headers"], locations: [] },
			legacy,
		);
		assert.deepEqual(onHost.npm_snippets, {
			applied: ["headers"],
			missing: [],
			unplaced: [],
			refused: ["legacy"],
			blocked: ["legacy"],
			shadowed: [],
		});
		assert.equal(onHost.npm_snippets_blocked, true);
		// none of its files are included
		assert.equal(onHost.advanced_config, "");
		assert.equal(onHost.npm_snippets_location, inc("headers", "location"));

		// on a custom location it blocks the whole host too (its server part would be at server level)
		const onLocation = expandHostSnippets(
			{
				advanced_config: "",
				snippets: [],
				locations: [{ path: "/admin", snippets: ["legacy"] }, { path: "/b" }],
			},
			legacy,
		);
		assert.deepEqual(onLocation.npm_snippets.refused, ["legacy"]);
		assert.deepEqual(onLocation.npm_snippets.blocked, ["legacy"]);
		assert.deepEqual(onLocation.npm_snippets.missing, []);
		assert.equal(onLocation.npm_snippets_blocked, true);
		assert.equal(onLocation.advanced_config, "");
		assert.equal(onLocation.locations[0].advanced_config, undefined);
		assert.equal(onLocation.locations[0].npm_missing_snippets, undefined);

		// a switched off location doesn't use it
		const off = expandHostSnippets(
			{
				advanced_config: "",
				snippets: [],
				locations: [{ path: "/admin", enabled: false, snippets: ["legacy"] }],
			},
			legacy,
		);
		assert.equal(off.npm_snippets_blocked, false);
		assert.deepEqual(off.npm_snippets.refused, []);

		// a regex location in a server part, and a plain one in a file it includes
		const regex = new Map([["re", { name: "re", server_config: "location ~ ^/internal/ { internal; }" }]]);
		assert.deepEqual(expandHostSnippets({ snippets: ["re"] }, regex).npm_snippets.blocked, ["re"]);
		const viaInclude = new Map([["inc", { name: "inc", server_config: "include /data/nginx/custom/x.conf;" }]]);
		const includes = createIncludeReader({ readFile: () => "location /internal/x { internal; }" });
		assert.deepEqual(expandHostSnippets({ snippets: ["inc"] }, viaInclude, { includes }).npm_snippets.refused, [
			"inc",
		]);
		assert.deepEqual(expandHostSnippets({ snippets: ["inc"] }, viaInclude).npm_snippets.refused, []);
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
