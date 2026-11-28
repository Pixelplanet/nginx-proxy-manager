/**
 * Named nginx config snippets: admin-managed pieces of nginx configuration that proxy hosts and their custom
 * locations include by name, eg. the two halves of an SSO setup with an auth proxy (Authelia, Authentik):
 *
 * - the server part (an internal `location ^~ /internal/authelia { ... }` the auth_request goes to) is included at
 *   server level of every host that uses the snippet, on the host or on one of its custom locations. Its locations
 *   must be `^~`, `=` or named ones, see checkServerPartLocations()
 * - the location part (`auth_request ...; error_page 401 =302 ...; proxy_set_header Remote-User ...;`) is
 *   included in each proxied location that uses it. A host's snippets apply to the whole host: every location
 *   NPM renders for it (the generated `location /`, every custom location, also regex and named ones, and the
 *   copies of them that serve cached assets). A custom location's own snippets go into that location.
 *
 * The database is the source of truth, the parts are written to SNIPPETS_DIR as <name>.server.conf and
 * <name>.location.conf (see internal/nginx-snippet.js), and the generated host configs include them. The include
 * lines are added to the advanced config of the host (server part) and of each location (location part) at render
 * time, after the user's own text, so everything that reads an advanced config while rendering (asset cache copy,
 * proxy_redirect, $uri use, included files that can't be read, the quarantine of a location that includes a broken
 * file) treats a snippet like any other `include`.
 *
 * Snippets are trusted nginx configuration like advanced config: only admins can write them, or put them on hosts.
 *
 * This module has no database imports so it can be unit tested.
 */

import { findForbiddenFileDirective } from "./nginx-advanced.js";
import { bracesBalanced, parseLocationPath, preflightLocation, prepareLocation } from "./nginx-locations.js";
import { scanNginxConfig } from "./nginx-tokenize.js";

const SNIPPETS_DIR = "/data/nginx/snippets";
const NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const MAX_SNIPPETS_PER_LIST = 20;
// stored text of one part, in bytes (UTF-8): the columns are MEDIUMTEXT on MySQL, see the migration
const MAX_PART_BYTES = 64 * 1024;
// raw nginx config from the npm.advanced_config label
const MAX_LABEL_CONFIG_BYTES = 16 * 1024;
const MAX_IGNORED_SNIPPETS = 10;
const PARTS = ["server", "location"];

/**
 * @param   {any} name
 * @returns {boolean}
 */
const isValidSnippetName = (name) => typeof name === "string" && NAME_PATTERN.test(name);

/**
 * @param   {String} name  a valid snippet name
 * @param   {String} part  server or location
 * @returns {String}
 */
const snippetFile = (name, part) => `${SNIPPETS_DIR}/${name}.${part}.conf`;

/**
 * @param   {any} list  stored or incoming list of snippet names
 * @returns {String[]} the names, trimmed, without duplicates, in their order; anything that isn't a string is left out
 */
const normaliseSnippetList = (list) => {
	if (!Array.isArray(list)) {
		return [];
	}
	const out = [];
	for (const raw of list) {
		if (typeof raw !== "string") {
			continue;
		}
		const name = raw.trim();
		if (name && !out.includes(name)) {
			out.push(name);
		}
	}
	return out;
};

/**
 * @param   {any} a
 * @param   {any} b
 * @returns {boolean} true when both name the same snippets in the same order
 */
const sameSnippetList = (a, b) => normaliseSnippetList(a).join(",") === normaliseSnippetList(b).join(",");

/**
 * Splits the npm.snippets label (comma and/or white space separated names).
 *
 * @param   {any} value
 * @returns {{names: String[], ignored: String[]}} names: valid names (at most MAX_SNIPPETS_PER_LIST, no duplicates),
 *          ignored: entries that aren't snippet names (at most MAX_IGNORED_SNIPPETS, cut to 100 characters)
 */
const splitLabelSnippets = (value) => {
	const names = [];
	const ignored = [];
	if (typeof value !== "string") {
		return { names, ignored };
	}
	for (const raw of value.split(/[\s,]+/)) {
		const name = raw.trim().toLowerCase();
		if (!name) {
			continue;
		}
		if (isValidSnippetName(name)) {
			if (!names.includes(name) && names.length < MAX_SNIPPETS_PER_LIST) {
				names.push(name);
			}
			continue;
		}
		const shown = name.slice(0, 100);
		if (ignored.length < MAX_IGNORED_SNIPPETS && !ignored.includes(shown)) {
			ignored.push(shown);
		}
	}
	return { names, ignored };
};

/**
 * How nginx reads the arguments of a location block (ngx_http_core_location() in src/http/ngx_http_core_module.c):
 * with two arguments the first is the modifier (`= /x`, `^~ /x`, `~ re`, `~* re`, anything else nginx rejects),
 * with one the modifier may be written onto the URI (`=/x`, `^~/x`, `~re`, `~*re`); `@name` is a named location,
 * anything else a plain prefix location.
 *
 * @param   {String[]} args  the location's arguments, as the tokenizer reads them
 * @returns {"exact"|"noregex"|"regex"|"named"|"prefix"|"invalid"}
 */
const locationKind = (args) => {
	if (args.length === 2) {
		const modifier = `${args[0]}`;
		if (modifier === "=") {
			return "exact";
		}
		if (modifier === "^~") {
			return "noregex";
		}
		return modifier === "~" || modifier === "~*" ? "regex" : "invalid";
	}
	if (args.length !== 1) {
		return "invalid";
	}
	const name = `${args[0]}`;
	if (name.startsWith("=")) {
		return "exact";
	}
	if (name.startsWith("^~")) {
		return "noregex";
	}
	if (name.startsWith("~")) {
		return "regex";
	}
	return name.startsWith("@") ? "named" : "prefix";
};

/**
 * A location's arguments as nginx reads them: the path written after `location` (as the templates write it, see
 * templates/_location.conf), read by the tokenizer nginx's reader is modelled on. Quotes and escapes are resolved
 * there, so `"~^/admin"` is the one argument `~^/admin` and `"=" /x` the two arguments `=` and `/x`.
 *
 * @param   {String} path
 * @returns {String[]}
 */
const readLocationArgs = (path) => {
	const text = `${path ?? ""}`.trim();
	if (!text) {
		return [];
	}
	const statement = scanNginxConfig(`location ${text} {}`).statements[0];
	return statement && statement.tokens[0] === "location" && statement.end === "{" ? statement.tokens.slice(1) : [];
};

/**
 * A custom location's path as nginx reads it (ngx_http_core_location(), see locationKind()). Unlike
 * parseLocationPath() (lib/nginx-locations.js), which reads the modifier only outside quotes, a quoted single
 * argument carries its modifier: `location "~^/admin"` is a regex location, `"=/x"` an exact one and `"^~/x"` a
 * `^~` one. Everything that decides which location nginx picks for a request with snippets uses this.
 *
 * @param   {String|String[]} path  the path, or the arguments as the tokenizer reads them
 * @returns {{kind: String, modifier: String, uri: String, isRegex: boolean, isNamed: boolean, isExact: boolean,
 *          isNoregex: boolean, caseless: boolean, normalised: String}} kind: see locationKind(); uri: the URI,
 *          pattern or name as nginx sees it (without the modifier), modifier: `=`, `^~`, `~`, `~*` or "" (prefix
 *          and named), normalised: `<modifier> <uri>`
 */
const nginxLocation = (path) => {
	const args = Array.isArray(path) ? path.map((a) => `${a}`) : readLocationArgs(path);
	const kind = locationKind(args);
	let modifier = "";
	let uri = "";
	if (kind !== "invalid") {
		if (args.length === 2) {
			modifier = args[0];
			uri = args[1];
		} else {
			const name = args[0];
			if (kind === "exact") {
				modifier = "=";
				uri = name.slice(1);
			} else if (kind === "noregex") {
				modifier = "^~";
				uri = name.slice(2);
			} else if (kind === "regex") {
				modifier = name.startsWith("~*") ? "~*" : "~";
				uri = name.slice(modifier.length);
			} else {
				uri = name;
			}
		}
	}
	return {
		kind,
		modifier,
		uri,
		isRegex: kind === "regex",
		isNamed: kind === "named",
		isExact: kind === "exact",
		isNoregex: kind === "noregex",
		caseless: modifier === "~*",
		normalised: modifier ? `${modifier} ${uri}` : uri,
	};
};

/**
 * The locations a snippet's server part defines at server level: the top-level blocks of the part and of the
 * files it includes (also nested includes).
 *
 * @param   {String} text  a server part
 * @param   {Object} [includes]  from createIncludeReader() (lib/nginx-includes.js); without it included files
 *                               aren't read
 * @returns {Array<{args: String[], file: String|null}>}
 */
const serverPartLocationArgs = (text, includes = null) => {
	const value = `${text ?? ""}`;
	const found = [];
	if (/location/.test(value)) {
		for (const statement of scanNginxConfig(value).statements) {
			if (statement.depth === 0 && statement.tokens[0] === "location") {
				found.push({ args: statement.tokens.slice(1), file: null });
			}
		}
	}
	if (includes && /include/.test(value)) {
		found.push(...(includes.scan(value).locations || []));
	}
	return found;
};

/**
 * The locations a snippet's server part defines at server level must be ones no regex location of the host can
 * take requests from: `^~` or `=` locations, or named ones (`@name`). nginx picks a plain prefix location only
 * when no regex location matches the URI, so `location /internal/authelia/authz` next to any regex location of the
 * host that matches it (an admin's own `~ ^/`, a non-admin can't add one) would answer the auth_request subrequest
 * from the app with 200: every request would pass. A regex location in a server part has the same problem with
 * the host's regex locations that come before it. Locations nested in a `^~` location are covered by it.
 *
 * Server level are the top-level blocks of the part and of the files it includes (also nested includes).
 *
 * @param   {String} text  a server part
 * @param   {Object} [includes]  from createIncludeReader() (lib/nginx-includes.js); without it included files
 *                               aren't read
 * @returns {{code: String, reason: String, detail: String}|null} code location_modifier and the location line
 *          (detail, cut to 200 characters) of the first location that is refused, null when there is none
 */
const checkServerPartLocations = (text, includes = null) => {
	for (const loc of serverPartLocationArgs(text, includes)) {
		const kind = locationKind(loc.args);
		if (kind === "exact" || kind === "noregex" || kind === "named") {
			continue;
		}
		const detail = ["location", ...loc.args].join(" ").slice(0, 200);
		const where = loc.file ? ` (in ${loc.file})` : "";
		return {
			code: "location_modifier",
			reason: `${detail}${where}: a location of the server part needs the modifier ^~ or = (or a name, @...), otherwise a regex location of the host can catch its requests`,
			detail,
		};
	}
	return null;
};

/**
 * Checks one part of a snippet before it is saved. The same file directive rules as advanced config apply
 * (lib/nginx-advanced.js), and the braces must be balanced as nginx reads them (a part is included on its own:
 * an unclosed block would swallow the rest of the host's config). A server part's locations must be `^~`, `=` or
 * named ones, see checkServerPartLocations().
 *
 * @param   {String} text
 * @param   {String} [part]      server or location
 * @param   {Object} [includes]  see checkServerPartLocations()
 * @returns {{code: String, reason: String, detail?: String}|null} null when the part may be saved
 */
const checkSnippetPart = (text, part = "location", includes = null) => {
	const value = `${text ?? ""}`;
	if (Buffer.byteLength(value, "utf8") > MAX_PART_BYTES) {
		return { code: "too_long", reason: `it is longer than ${MAX_PART_BYTES / 1024} KiB` };
	}
	if (!bracesBalanced(value)) {
		return { code: "unbalanced_braces", reason: "its braces { } are not balanced" };
	}
	const forbidden = findForbiddenFileDirective(value);
	if (forbidden) {
		return { code: "forbidden_directive", reason: forbidden.reason };
	}
	return part === "server" ? checkServerPartLocations(value, includes) : null;
};

/**
 * The only directives the npm.advanced_config label may use, each as a flat statement (`name args;`) at the top
 * level. The label comes from whoever can start containers, not from an admin, so it is limited to what changes
 * how the host talks to its own upstream and what it answers, never what nginx reads, writes or runs:
 *
 * - response headers: add_header, proxy_hide_header, proxy_pass_header and the headers-more directives for them
 *   (more_set_headers, more_clear_headers). Request headers to the upstream are not on the list
 *   (proxy_set_header, more_set_input_headers, more_clear_input_headers): they are exactly what an auth snippet
 *   controls. A label `proxy_set_header Remote-User admin;` next to a snippet's `proxy_set_header Remote-User
 *   $user;` would send both values (`admin, alice`), and an upstream that trusts the header would take the first.
 * - request body and buffering: client_max_body_size, client_body_buffer_size, proxy_buffering,
 *   proxy_request_buffering, proxy_buffer_size, proxy_buffers, proxy_busy_buffers_size (in memory; the temp file
 *   paths are not on the list)
 * - timeouts: proxy_read_timeout, proxy_send_timeout, proxy_connect_timeout
 * - the connection to the upstream that NPM already proxies to: proxy_http_version, proxy_ssl_server_name
 *   (proxy_ssl_verify is left out: it needs proxy_ssl_trusted_certificate, a file)
 * - rewriting what the upstream sends: proxy_redirect, proxy_cookie_path, proxy_cookie_domain, proxy_cookie_flags,
 *   sub_filter, sub_filter_once, sub_filter_types
 * - compression and expiry: gzip, gzip_types, expires
 *
 * Everything else is refused, in particular blocks (location, if, limit_except, ...), files and paths (include,
 * alias, root, *_temp_path, proxy_store, access_log, ssl_*), other upstreams and subrequests (proxy_pass,
 * auth_request, mirror), WebDAV (dav_methods), Lua, perl, njs and ssi. Anything else goes through a snippet,
 * which an admin writes.
 */
const LABEL_DIRECTIVES = new Set([
	"proxy_hide_header",
	"proxy_pass_header",
	"add_header",
	"more_set_headers",
	"more_clear_headers",
	"client_max_body_size",
	"client_body_buffer_size",
	"proxy_buffering",
	"proxy_request_buffering",
	"proxy_buffer_size",
	"proxy_buffers",
	"proxy_busy_buffers_size",
	"proxy_read_timeout",
	"proxy_send_timeout",
	"proxy_connect_timeout",
	"proxy_http_version",
	"proxy_ssl_server_name",
	"proxy_redirect",
	"proxy_cookie_path",
	"proxy_cookie_domain",
	"proxy_cookie_flags",
	"sub_filter",
	"sub_filter_once",
	"sub_filter_types",
	"gzip",
	"gzip_types",
	"expires",
]);

/**
 * Raw nginx config from a container's npm.advanced_config label, see lib/upstream/docker.js. Unlike a snippet
 * it comes from whoever can start containers: only the directives of LABEL_DIRECTIVES, each a flat statement at
 * the top level, at most MAX_LABEL_CONFIG_BYTES bytes. The text is read with the tokenizer nginx's own reader is
 * modelled on (lib/nginx-tokenize.js, Lua aware), so a quoted or escaped directive name is seen as nginx sees it.
 *
 * @param   {any} text
 * @returns {{code: String|null, reason: String|null, directive: String|null}} code null: the text may be offered
 *          for review. Otherwise too_long, unbalanced_braces, invalid (nginx would reject it) or not_allowed with
 *          the first directive that isn't allowed (cut to 64 characters).
 */
const checkLabelAdvancedConfig = (text) => {
	const value = typeof text === "string" ? text : "";
	const refuse = (code, reason, directive = null) => ({ code, reason, directive });
	if (Buffer.byteLength(value, "utf8") > MAX_LABEL_CONFIG_BYTES) {
		return refuse("too_long", `longer than ${MAX_LABEL_CONFIG_BYTES / 1024} KiB`);
	}
	if (!bracesBalanced(value)) {
		return refuse("unbalanced_braces", "its braces { } are not balanced");
	}
	const scanned = scanNginxConfig(value);
	for (const statement of scanned.statements) {
		const name = `${statement.tokens[0] ?? ""}`;
		const shown = name.slice(0, 64);
		if (!LABEL_DIRECTIVES.has(name)) {
			return refuse("not_allowed", `${shown || "{"} is not allowed in a label`, shown || "{");
		}
		if (statement.end === "eof") {
			return refuse("invalid", `${shown} doesn't end with ;`);
		}
		if (statement.end !== ";" || statement.depth !== 0 || statement.lua) {
			return refuse("not_allowed", `${shown} is only allowed as a statement (name value;)`, shown);
		}
		if (statement.tokens.length < 2) {
			return refuse("invalid", `${shown} has no value`);
		}
	}
	if (!scanned.balanced || scanned.unterminated || scanned.errors.length) {
		return refuse("invalid", "nginx would not read it");
	}
	return refuse(null, null);
};

/**
 * @param   {String} name
 * @param   {String} part
 * @returns {String} the include line of a snippet part
 */
const includeLine = (name, part) => `include ${snippetFile(name, part)};`;

/**
 * @param   {String} advanced  the user's advanced config
 * @param   {String[]} lines   include lines to add after it
 * @returns {String}
 */
const appendLines = (advanced, lines) => {
	const text = `${advanced ?? ""}`;
	if (!lines.length) {
		return text;
	}
	const sep = text === "" || text.endsWith("\n") ? "" : "\n";
	return `${text}${sep}${lines.join("\n")}`;
};

/**
 * @param   {Object} snippet  {server_config, location_config}
 * @param   {String} part
 * @returns {boolean}
 */
const hasPart = (snippet, part) => `${snippet?.[`${part}_config`] ?? ""}`.trim() !== "";

// the host's asset cache location (conf.d/include/assets.conf, templates/_assets.conf): server level, before every
// custom location
const ASSET_CACHE_PATH = "~* ^.*\\.(css|js|jpe?g|gif|png|webp|woff|woff2|eot|ttf|svg|ico|css\\.map|js\\.map)$";
// served by NPM's own challenge location without any auth (conf.d/include/letsencrypt-acme-challenge.conf)
const ACME_CHALLENGE_PATH = "/.well-known/acme-challenge/";
// written into the config of a host that uses snippets: a config without it (or with an older version) was
// written before these checks and is regenerated at startup, see reconcile() in internal/nginx.js
const SNIPPETS_GUARD_VERSION = 1;
const SNIPPETS_GUARD_MARKER = `# npm-snippets-guard: ${SNIPPETS_GUARD_VERSION}`;

const isOn = (value) => value === 1 || value === true;

/**
 * The text every URI a regex location matches starts with, when it shows: the pattern starts with `^` and goes on
 * with literal characters (`^/admin/(.*)` -> `/admin/`). A character that a quantifier makes optional (`?`, `*`,
 * `{`) is left out, an alternation (`|`) anywhere gives nothing (`^/a|/b` also matches `/x/b`).
 *
 * @param   {Object} parsed  nginxLocation() of a regex location
 * @returns {String|null} null when nothing is known
 */
const regexLiteralPrefix = (parsed) => {
	const src = parsed.uri;
	if (!parsed.isRegex || !src.startsWith("^") || src.includes("|")) {
		return null;
	}
	let lit = "";
	for (let i = 1; i < src.length; i++) {
		let ch = src[i];
		if (ch === "\\") {
			const next = src[i + 1];
			// \d, \w, \x5c, ... are no literal of their own
			if (next === undefined || /[A-Za-z0-9]/.test(next)) {
				break;
			}
			ch = next;
			i++;
		} else if (".[]()*+?{}^$".includes(ch)) {
			break;
		}
		const after = src[i + 1];
		if (after === "?" || after === "*" || after === "{") {
			break;
		}
		lit += ch;
	}
	if (!lit) {
		return null;
	}
	return parsed.caseless ? lit.toLowerCase() : lit;
};

/**
 * @param   {Object}  regex    nginxLocation() of a regex location
 * @param   {String}  uri
 * @param   {boolean} exact    true: only the URI itself, false: every URI that starts with it
 * @returns {boolean} false only when the regex can't match (any of) them, see regexLiteralPrefix()
 */
const regexMayMatch = (regex, uri, exact) => {
	const lit = regexLiteralPrefix(regex);
	if (lit === null) {
		return true;
	}
	const value = regex.caseless ? uri.toLowerCase() : uri;
	return exact ? value.startsWith(lit) : value.startsWith(lit) || lit.startsWith(value);
};

/**
 * @param   {Object} a  nginxLocation() of a regex location
 * @param   {Object} b  nginxLocation() of a regex location
 * @returns {boolean} false only when no URI can match both
 */
const regexesMayOverlap = (a, b) => {
	const la = regexLiteralPrefix(a);
	const lb = regexLiteralPrefix(b);
	if (la === null || lb === null) {
		return true;
	}
	const [x, y] = a.caseless || b.caseless ? [la.toLowerCase(), lb.toLowerCase()] : [la, lb];
	return x.startsWith(y) || y.startsWith(x);
};

const isPrefixLike = (parsed) => parsed.kind === "prefix" || parsed.isNoregex || parsed.isExact;

/**
 * Whether nginx would pick `m` for a request that `l` would otherwise get (ngx_http_core_find_location()): an
 * exact location first, then the longest prefix location (`^~` ones end the search there), its nested locations,
 * then the regex locations in their order. Regexes are assumed to match unless regexLiteralPrefix() shows they
 * can't.
 *
 * @param   {Object} m  {p: nginxLocation(), index, nested, generated}: nested: it has the nested asset location
 * @param   {Object} l  the same for the protected location
 * @returns {boolean}
 */
const takesRequestsFrom = (m, l) => {
	const M = m.p;
	const L = l.p;
	if (M.isNamed || M.kind === "invalid") {
		return false;
	}
	if (L.kind === "prefix" || L.isNoregex) {
		if (isPrefixLike(M)) {
			return M.uri.startsWith(L.uri) && (M.isExact || M.uri !== L.uri);
		}
		if (L.isNoregex) {
			return false;
		}
		// the host's asset location: the protected location's own nested one is chosen before it
		return m.generated ? !l.nested : regexMayMatch(M, L.uri, false);
	}
	if (L.isRegex) {
		if (M.isExact) {
			return regexMayMatch(L, M.uri, true);
		}
		if (M.isNoregex) {
			return regexMayMatch(L, M.uri, false);
		}
		if (M.kind === "prefix") {
			// its nested asset location (a regex) is tried before the regex locations of the server
			return m.nested && regexMayMatch(L, M.uri, false);
		}
		return (m.generated || m.index < l.index) && regexesMayOverlap(M, L);
	}
	return false;
};

/**
 * Whether a location catches requests that go to a location of a snippet's server part (`^~` or `=`, see
 * checkServerPartLocations()), eg. the internal location the auth_request subrequest goes to: answered from the
 * app with 200, every request would pass.
 *
 * @param   {Object} M       nginxLocation() of a location of the host
 * @param   {Object} target  serverPartLocations() entry
 * @returns {boolean}
 */
const catchesServerLocation = (M, target) => {
	if (target.isNoregex) {
		return isPrefixLike(M) && M.uri.startsWith(target.uri);
	}
	if (target.isExact) {
		return M.isExact && M.uri === target.uri;
	}
	return false;
};

/**
 * Render-time check of a host that uses snippets: the guarantee that what a snippet protects is not served
 * without it, whatever was saved (also before a check existed, by whoever) and however it is spelled (paths are
 * read as nginx reads them, nginxLocation()). For every enabled location that is rendered (custom ones and those
 * NPM generates, see takesRequestsFrom()):
 *
 * - server_location: no location may catch the requests to a location of the snippets' server parts
 *   (catchesServerLocation()). The location is left out (not even a 503 stub: that would catch them too);
 *   its requests then go to the server part's location.
 * - location: a location with snippets of its own (not the host's, those are in every location) must not lose
 *   requests to another location that doesn't have all of them (a regex location, a longer prefix or an exact one
 *   within its path, ...). That other location is replaced by a 503 stub.
 * - asset_cache: the same, by the host's asset cache location (Cache Assets on, a regex location with snippets of
 *   its own): the whole host is blocked (503).
 * - unprotected: a location that doesn't get the location parts of the host's snippets (only a defect of NPM
 *   itself could cause it): the whole host is blocked.
 * - advanced_config / server_part: the same as location (or server_location), by a location that an
 *   administrator wrote at server level, in the host's advanced config or in the server part of one of the
 *   snippets it uses (also in the files they include). That text can't be replaced by a stub: the whole host is
 *   blocked. A server part's location counts as having its own snippet (eg. Authentik's outpost location next
 *   to the snippet's auth_request on `/`).
 * - acme_challenge: a custom location within `/.well-known/acme-challenge/`, the path NPM's own challenge location
 *   serves without any auth (conf.d/include/letsencrypt-acme-challenge.conf): replaced by a 503 stub.
 *
 * @param   {Object} host  the host (caching_enabled)
 * @param   {Array}  locations  the expanded copies of its locations (snippet include lines added)
 * @param   {Object} opts
 * @param   {String[]} opts.hostNames  location parts of the host's snippets (in every location)
 * @param   {String[][]} opts.locationNames  per location: the names whose location part it includes
 * @param   {Array<Object>} opts.targets  serverPartLocations() of the applied snippets
 * @param   {Array<Object>} [opts.fixed]  the server-level locations an administrator wrote:
 *                          {p: nginxLocation(), path, names, source: "advanced_config"|"server_part", target}
 *                          (target: the serverPartLocations() entry itself, for a server part's location)
 * @returns {{conflicts: Array<{path: String, by: String, reason: String}>, quarantine: Map<Number, Object>,
 *          blocked: String[]}} quarantine: location index -> {by, stub}; blocked: names that block the host
 */
const findSnippetConflicts = (host, locations, opts) => {
	const { hostNames, locationNames, targets } = opts;
	const conflicts = [];
	const quarantine = new Map();
	const blocked = [];
	const entries = [];
	locations.forEach((loc, index) => {
		if (!loc || typeof loc !== "object" || loc.enabled === false) {
			return;
		}
		const prepared = prepareLocation(Object.assign({ caching_enabled: host.caching_enabled }, loc));
		// disabled, or already a 503 stub (eg. a missing snippet)
		if (preflightLocation(prepared)) {
			return;
		}
		const p = nginxLocation(prepared.path);
		if (p.kind === "invalid") {
			return;
		}
		// as buildLocationContext() (lib/nginx-locations.js) decides it
		const pr2 = parseLocationPath(prepared.path);
		entries.push({
			index,
			path: prepared.path,
			p,
			names: locationNames[index] || [],
			nested: isOn(prepared.caching_enabled) && !pr2.isExact && !pr2.isNamed,
			generated: false,
		});
	});
	const add = (conflict) => {
		if (!conflicts.some((c) => c.path === conflict.path && c.by === conflict.by && c.reason === conflict.reason)) {
			conflicts.push(conflict);
		}
	};
	// rendered before the custom locations (templates/proxy_host.conf), so before every regex one of them
	const fixed = (opts.fixed || []).map((f, i) => ({
		index: -2 - i,
		path: f.path,
		p: f.p,
		names: f.names || [],
		nested: false,
		generated: false,
		fixed: f.source,
		target: f.target || null,
	}));

	for (const m of entries) {
		const target = targets.find((t) => catchesServerLocation(m.p, t));
		if (target) {
			add({ path: m.path, by: target.text, reason: "server_location" });
			quarantine.set(m.index, { by: target.text, stub: false });
		}
		if (hostNames.some((name) => !m.names.includes(name))) {
			add({ path: m.path, by: m.path, reason: "unprotected" });
			blocked.push(...hostNames.filter((name) => !m.names.includes(name)));
		}
		if (isPrefixLike(m.p) && m.p.uri.startsWith(ACME_CHALLENGE_PATH)) {
			add({ path: m.path, by: `^~ ${ACME_CHALLENGE_PATH}`, reason: "acme_challenge" });
			if (!quarantine.has(m.index)) {
				quarantine.set(m.index, { by: `^~ ${ACME_CHALLENGE_PATH}`, stub: true });
			}
		}
	}
	for (const m of fixed) {
		const target = targets.find((t) => t !== m.target && catchesServerLocation(m.p, t));
		if (target) {
			add({ path: m.path, by: target.text, reason: m.fixed });
			blocked.push(...(target.owner ? [target.owner] : m.names));
		}
	}

	const assets = isOn(host.caching_enabled)
		? {
				index: -1,
				path: ASSET_CACHE_PATH,
				p: nginxLocation(ASSET_CACHE_PATH),
				names: hostNames,
				nested: false,
				generated: true,
			}
		: null;
	const candidates = [...(assets ? [assets] : []), ...fixed, ...entries];
	for (const l of entries) {
		const own = l.names.filter((name) => !hostNames.includes(name));
		if (!own.length) {
			continue;
		}
		if (quarantine.get(l.index)?.stub === false) {
			continue;
		}
		for (const m of candidates) {
			if (m === l || quarantine.get(m.index)?.stub === false || own.every((name) => m.names.includes(name))) {
				continue;
			}
			if (!takesRequestsFrom(m, l)) {
				continue;
			}
			if (m.generated || m.fixed) {
				add({ path: m.path, by: l.path, reason: m.fixed || "asset_cache" });
				blocked.push(...own);
			} else {
				add({ path: m.path, by: l.path, reason: "location" });
				if (!quarantine.has(m.index)) {
					quarantine.set(m.index, { by: l.path, stub: true });
				}
			}
		}
	}
	return { conflicts, quarantine, blocked: normaliseSnippetList(blocked) };
};

/**
 * Whether a host's own advanced config defines a location (also in a file it includes): the snippets of the host
 * can't be added to it, so a request it serves would bypass them.
 *
 * @param   {String} advanced  the host's advanced config, without the snippet include lines
 * @param   {Object} [includes]  from createIncludeReader() (lib/nginx-includes.js)
 * @returns {boolean}
 */
const advancedDefinesLocation = (advanced, includes = null) => {
	const text = `${advanced ?? ""}`;
	if (!/location/.test(text) && !/include/.test(text)) {
		return false;
	}
	if (scanNginxConfig(text).statements.some((st) => st.tokens[0] === "location")) {
		return true;
	}
	return includes ? includes.scan(text).directives.has("location") : false;
};

/**
 * The host as it is rendered with its snippets: a copy whose advanced config (and each location's) ends with the
 * include lines of the snippets it uses.
 *
 * A snippet is often what protects an app (an auth_request), so what can't get its snippets is not served
 * without them (fail closed):
 *
 * - unknown names (not in `snippets`, eg. a snippet removed directly in the database) are listed as missing.
 *   One on the host itself blocks the whole host (npm_snippets_blocked: every request gets a 503, see
 *   templates/proxy_host.conf); one on an enabled custom location is set on that location's copy as
 *   npm_missing_snippets, and preflightLocation() (lib/nginx-locations.js) replaces the location by a 503 stub
 * - location parts of the host's snippets that can't cover the whole host (unplaced, see below) block the host
 *   as well; a save that would cause this is refused, see internalHost.assertSnippetsPlaced()
 * - a snippet whose server part defines a location that a regex location could take requests from (refused, see
 *   checkServerPartLocations(); saved before such snippets were refused, or a file it includes changed since)
 *   blocks every host that uses it, on the host or on an enabled custom location. None of its files are included.
 *
 * - server parts: of the host's snippets and of every location's that is not switched off, each once
 * - location parts: the host's snippets apply to the whole host. They go into the generated `location /` and the
 *   host's asset cache location (npm_snippets_location, see templates/proxy_host.conf and _assets.conf) and into
 *   every custom location (regex and named ones too; the nested asset location repeats the location's advanced
 *   config), followed by the location's own snippets that aren't the host's. When the host's own advanced config
 *   defines a location (opts.advancedHasLocation), the requests it serves would bypass them: they are listed as
 *   unplaced (shown in the UI). A location's own snippets go into that location only.
 * - locations that would serve requests without the snippets that protect them (findSnippetConflicts(), paths
 *   read as nginx reads them): the location is quarantined (npm_snippet_conflict, see preflightLocation() in
 *   lib/nginx-locations.js), or the whole host is blocked when NPM generates it (the asset cache location). Listed
 *   as shadowed.
 * - every location that gets snippet location parts renders its access list with `satisfy all`
 *   (npm_snippets_satisfy_all, see templates/_access.conf): with snippets an access list can only restrict further
 *
 * @param   {Object}   host       proxy host row (advanced_config, snippets, locations)
 * @param   {Map<String, Object>} snippets  the existing snippets by name ({server_config, location_config})
 * @param   {Object}   [opts]
 * @param   {boolean}  [opts.advancedHasLocation]  the host's advanced config defines a location, see
 *                                                 advancedDefinesLocation()
 * @param   {Object}   [opts.includes]  from createIncludeReader() (lib/nginx-includes.js): the files the server
 *                                      parts include are checked too, see checkServerPartLocations()
 * @returns {Object} a copy with advanced_config, locations, npm_snippets_location, npm_snippets_blocked,
 *          npm_snippets_satisfy_all, npm_snippets_guard and npm_snippets ({applied, missing, unplaced, refused,
 *          blocked, shadowed}: blocked = the host's missing and unplaced names, every refused one and those of
 *          the asset_cache conflicts, empty unless the whole host is blocked; shadowed: findSnippetConflicts()) set
 */
const expandHostSnippets = (host, snippets, opts = {}) => {
	const out = Object.assign({}, host);
	const hostNames = normaliseSnippetList(host.snippets);
	const locations = Array.isArray(host.locations) ? host.locations : [];
	const missing = [];
	const applied = [];
	const refused = snippetNamesOfHost({
		snippets: hostNames,
		locations: locations.filter((loc) => loc && loc.enabled !== false),
	}).filter(
		(name) => snippets.has(name) && checkServerPartLocations(snippets.get(name)?.server_config, opts.includes),
	);
	const known = (name) => {
		if (snippets.has(name) && !refused.includes(name)) {
			return true;
		}
		if (!snippets.has(name) && !missing.includes(name)) {
			missing.push(name);
		}
		return false;
	};
	const used = (name) => {
		if (!applied.includes(name)) {
			applied.push(name);
		}
	};

	const serverNames = [];
	const addServer = (name) => {
		if (known(name) && !serverNames.includes(name)) {
			serverNames.push(name);
		}
	};
	for (const name of hostNames) {
		addServer(name);
	}
	for (const loc of locations) {
		if (loc && loc.enabled !== false) {
			for (const name of normaliseSnippetList(loc.snippets)) {
				addServer(name);
			}
		}
	}
	const serverLines = [];
	for (const name of serverNames) {
		used(name);
		if (hasPart(snippets.get(name), "server")) {
			serverLines.push(includeLine(name, "server"));
		}
	}
	out.advanced_config = appendLines(host.advanced_config, serverLines);

	const hostLocationNames = hostNames.filter(
		(name) => snippets.has(name) && !refused.includes(name) && hasPart(snippets.get(name), "location"),
	);
	const locationNames = [];
	out.locations = locations.map((loc, index) => {
		if (!loc || typeof loc !== "object") {
			return loc;
		}
		const all = normaliseSnippetList(loc.snippets);
		const names = all.filter((name) => known(name));
		// a refused snippet blocks the whole host instead
		const absent =
			loc.enabled === false ? [] : all.filter((name) => !names.includes(name) && !refused.includes(name));
		const merged = [...hostLocationNames, ...names.filter((n) => !hostLocationNames.includes(n))].filter((name) =>
			hasPart(snippets.get(name), "location"),
		);
		locationNames[index] = merged;
		const lines = merged.map((name) => includeLine(name, "location"));
		const changes = {};
		if (lines.length) {
			changes.advanced_config = appendLines(loc.advanced_config, lines);
			// an access list with "satisfy any" would let a request through that only passes the list's allow
			// rules, without the snippet's auth_request (both run in the access phase): see templates/_access.conf
			changes.npm_snippets_satisfy_all = true;
		}
		if (absent.length) {
			changes.npm_missing_snippets = absent;
		}
		return Object.keys(changes).length ? Object.assign({}, loc, changes) : loc;
	});

	const usesSnippets = hostNames.length > 0 || serverNames.length > 0 || missing.length > 0;
	let found = { conflicts: [], quarantine: new Map(), blocked: [] };
	if (usesSnippets) {
		const serverLocations = serverNames
			.filter((name) => hasPart(snippets.get(name), "server"))
			.flatMap((name) =>
				serverPartLocations(snippets.get(name).server_config, opts.includes).map((t) =>
					Object.assign(t, { owner: name }),
				),
			);
		found = findSnippetConflicts(host, out.locations, {
			hostNames: hostLocationNames,
			locationNames,
			targets: serverLocations.filter((t) => t.isExact || t.isNoregex),
			fixed: [
				...serverPartLocations(host.advanced_config, opts.includes).map((t) => ({
					p: t,
					path: t.normalised,
					names: [],
					source: "advanced_config",
				})),
				...serverLocations.map((t) => ({
					p: t,
					path: t.normalised,
					names: [t.owner],
					source: "server_part",
					target: t,
				})),
			],
		});
	}
	for (const [index, conflict] of found.quarantine) {
		out.locations[index] = Object.assign({}, out.locations[index], { npm_snippet_conflict: conflict });
	}

	const unplaced = opts.advancedHasLocation ? hostLocationNames : [];
	out.npm_snippets_location = hostLocationNames.map((name) => includeLine(name, "location")).join("\n    ");
	out.npm_snippets_satisfy_all = hostLocationNames.length > 0;
	out.npm_snippets_guard = snippetNamesOfHost(host).length ? SNIPPETS_GUARD_MARKER : "";
	const blocked = normaliseSnippetList([
		...hostNames.filter((name) => !snippets.has(name)),
		...unplaced,
		...refused,
		...found.blocked,
	]);
	out.npm_snippets_blocked = blocked.length > 0;
	out.npm_snippets = {
		applied,
		missing,
		unplaced,
		refused,
		blocked,
		shadowed: found.conflicts,
	};
	out.npm_snippets_expanded = true;
	return out;
};

/**
 * The key nginx tells locations apart by: `/x` and `^~ /x` are the same prefix location (nginx refuses both in one
 * server, "duplicate location"), `/x` and `/x/` are two different ones, as are `= /x` and `/x`. Regex locations
 * are told apart by modifier (`~` or `~*`) and pattern, named ones by name. The path is read as nginx reads it
 * (nginxLocation()): `"=/x"` is `= /x`, `"~^/x"` is `~ ^/x`.
 *
 * @param   {String} path
 * @returns {String}
 */
const locationKey = (path) => {
	const parsed = nginxLocation(path);
	if (parsed.isRegex) {
		return `${parsed.modifier} ${parsed.uri}`;
	}
	if (parsed.isNamed) {
		return `named ${parsed.uri}`;
	}
	if (parsed.kind === "invalid") {
		return `invalid ${`${path ?? ""}`.trim()}`;
	}
	return `${parsed.isExact ? "=" : "prefix"} ${parsed.uri}`;
};

/**
 * For a user who isn't an admin, the custom locations of a host save must keep the snippets of the saved ones
 * (only admins put snippets on locations or take them off, see internalHost.assertSnippetsUnchanged()):
 *
 * - each incoming location is matched to a saved one by locationKey() (the n-th location with a key to the n-th
 *   saved one with it). Its snippets must be those of its match (none without a match); omitted, they are kept.
 * - a saved location with snippets must stay: not deleted, not renamed (a new key), not switched off. So
 *   snippets can't move from one location to another either.
 * - no new location (a new key, or a location switched on again) may take requests away from an enabled
 *   location with snippets: no regex location, and no prefix or exact location within the path of a protected
 *   prefix location (`/admin/x`, `/adminx` or `= /admin` next to `/admin`). When a protected location is a regex
 *   one, no new location at all except named ones, no change of modifier (`/x` to `^~ /x`), and the order of the
 *   regex locations (the first matching one wins) must stay.
 *
 * The host's own snippets need none of this: they apply to every location, see expandHostSnippets().
 *
 * @param   {Array} locations  incoming; omitted snippets are filled in
 * @param   {Array} [saved]    the host's saved locations
 * @returns {String|null} why the change is refused (changed, removed, disabled, shadowed), null when allowed
 */
const checkLocationSnippetChange = (locations, saved) => {
	const existing = Array.isArray(saved) ? saved : [];
	const incoming = Array.isArray(locations) ? locations : [];
	const enabled = (loc) => loc?.enabled !== false;
	const names = (loc) => normaliseSnippetList(loc?.snippets);
	const keyed = new Map();
	existing.forEach((loc, j) => {
		const key = locationKey(loc?.path);
		keyed.set(key, [...(keyed.get(key) || []), j]);
	});
	const seen = new Map();
	const match = incoming.map((loc) => {
		const key = locationKey(loc?.path);
		const n = seen.get(key) || 0;
		seen.set(key, n + 1);
		const j = (keyed.get(key) || [])[n];
		return typeof j === "number" ? j : -1;
	});

	for (const [i, loc] of incoming.entries()) {
		const expected = match[i] === -1 ? [] : names(existing[match[i]]);
		if (typeof loc.snippets === "undefined") {
			loc.snippets = [...expected];
		} else if (names(loc).join(",") !== expected.join(",")) {
			return "changed";
		}
	}
	const kept = new Set(match.filter((j) => j !== -1));
	for (const [j, loc] of existing.entries()) {
		if (names(loc).length && !kept.has(j)) {
			return "removed";
		}
	}
	for (const [i, loc] of incoming.entries()) {
		const old = match[i] === -1 ? null : existing[match[i]];
		if (old && names(old).length && enabled(old) && !enabled(loc)) {
			return "disabled";
		}
	}

	const protectedLocations = existing
		.filter((loc) => enabled(loc) && names(loc).length)
		.map((loc) => nginxLocation(loc.path));
	if (!protectedLocations.length) {
		return null;
	}
	const regexProtected = protectedLocations.some((p) => p.isRegex);
	const prefixes = protectedLocations.filter((p) => !p.isRegex && !p.isNamed && !p.isExact).map((p) => p.uri);
	for (const [i, loc] of incoming.entries()) {
		if (!enabled(loc)) {
			continue;
		}
		const parsed = nginxLocation(loc.path);
		const old = match[i] === -1 ? null : existing[match[i]];
		if (old && enabled(old)) {
			if (regexProtected && nginxLocation(old.path).modifier !== parsed.modifier) {
				return "shadowed";
			}
			continue;
		}
		if (parsed.isNamed) {
			continue;
		}
		if (regexProtected) {
			return "shadowed";
		}
		if ((parsed.isRegex || parsed.kind === "invalid") && prefixes.length) {
			return "shadowed";
		}
		if (!parsed.isRegex && prefixes.some((prefix) => parsed.uri.startsWith(prefix))) {
			return "shadowed";
		}
	}
	if (regexProtected) {
		const order = (list) =>
			list.filter((loc) => enabled(loc) && nginxLocation(loc?.path).isRegex).map((loc) => locationKey(loc.path));
		if (order(incoming).join("\n") !== order(existing).join("\n")) {
			return "shadowed";
		}
	}
	return null;
};

/**
 * The locations a snippet's server part defines at server level, eg. the internal location an auth_request goes
 * to (`location ^~ /internal/authelia/authz`), as nginx reads them (nginxLocation()), see serverPartLocationArgs().
 *
 * @param   {String} text  a server part
 * @param   {Object} [includes]  see serverPartLocationArgs()
 * @returns {Array<Object>} nginxLocation() of each, with `text`: the location line (cut to 200 characters)
 */
const serverPartLocations = (text, includes = null) =>
	serverPartLocationArgs(text, includes).map((loc) =>
		Object.assign(nginxLocation(loc.args), { text: ["location", ...loc.args].join(" ").slice(0, 200) }),
	);

/**
 * For a user who isn't an admin: a new custom location must not catch the requests that go to a location of the
 * host's snippets' server parts. Above all the auth_request subrequest: a regex location `~ ^/` is chosen over the
 * prefix location `/internal/authelia/authz` and would answer it with 200 from any upstream, so every request
 * would pass. Refused, for a location with a new key (see checkLocationSnippetChange()) that is switched on:
 *
 * - a regex location (it may match any URI under those locations)
 * - a prefix or exact location within the path of one of them (`/outpost.goauthentik.io/auth`, `= /internal/x`)
 * - when one of them is a regex location: any exact or `^~` location, and a modifier changed to `^~`
 *
 * Named locations can't catch requests. An admin's own regex locations are left alone: a server part may only
 * define `^~`, `=` and named locations (see checkServerPartLocations()), which no regex location can take over.
 *
 * @param   {Array} locations    incoming
 * @param   {Array} [saved]      the host's saved locations
 * @param   {Array<Object>} serverLocations  serverPartLocations() of the snippets the host uses
 * @returns {String|null} "shadowed" when refused
 */
const checkServerLocationShadowing = (locations, saved, serverLocations) => {
	const targets = (serverLocations || []).filter((p) => p.uri && !p.isNamed);
	if (!targets.length) {
		return null;
	}
	const existing = Array.isArray(saved) ? saved : [];
	const incoming = Array.isArray(locations) ? locations : [];
	const enabled = (loc) => loc?.enabled !== false;
	const regexTarget = targets.some((p) => p.isRegex);
	const prefixes = targets.filter((p) => !p.isRegex).map((p) => p.uri);
	const keyed = new Map();
	for (const loc of existing) {
		const key = locationKey(loc?.path);
		keyed.set(key, [...(keyed.get(key) || []), loc]);
	}
	const seen = new Map();
	for (const loc of incoming) {
		const key = locationKey(loc?.path);
		const n = seen.get(key) || 0;
		seen.set(key, n + 1);
		const old = (keyed.get(key) || [])[n];
		if (!enabled(loc)) {
			continue;
		}
		const parsed = nginxLocation(loc.path);
		if (old && enabled(old)) {
			if (regexTarget && parsed.modifier === "^~" && nginxLocation(old.path).modifier !== "^~") {
				return "shadowed";
			}
			continue;
		}
		if (parsed.isNamed) {
			continue;
		}
		if (parsed.isRegex || parsed.kind === "invalid") {
			return "shadowed";
		}
		if (regexTarget && (parsed.isExact || parsed.modifier === "^~")) {
			return "shadowed";
		}
		if (prefixes.some((prefix) => parsed.uri.startsWith(prefix))) {
			return "shadowed";
		}
	}
	return null;
};

/**
 * For a user who isn't an admin: the access lists of a host's custom locations that carry snippets (their own, or
 * all of them when the host has snippets) stay as they are. With snippets an access list can only restrict
 * further (`satisfy all`, see templates/_access.conf), but which list applies there is the admin's choice, like the
 * snippets themselves. Locations are matched as in checkLocationSnippetChange(); an omitted access list is kept.
 *
 * @param   {Array}   locations  incoming; omitted access lists are filled in
 * @param   {Array}   [saved]    the host's saved locations
 * @param   {boolean} hostSnippets  the host has snippets of its own
 * @returns {boolean} true when an access list would change
 */
const checkLocationAccessListChange = (locations, saved, hostSnippets) => {
	const existing = Array.isArray(saved) ? saved : [];
	const keyed = new Map();
	for (const loc of existing) {
		const key = locationKey(loc?.path);
		keyed.set(key, [...(keyed.get(key) || []), loc]);
	}
	const seen = new Map();
	const listOf = (loc) => Number.parseInt(loc?.access_list_id ?? 0, 10) || 0;
	for (const loc of Array.isArray(locations) ? locations : []) {
		const key = locationKey(loc?.path);
		const n = seen.get(key) || 0;
		seen.set(key, n + 1);
		const old = (keyed.get(key) || [])[n];
		if (!old || !(hostSnippets || normaliseSnippetList(old.snippets).length)) {
			continue;
		}
		if (typeof loc.access_list_id === "undefined") {
			if (typeof old.access_list_id !== "undefined") {
				loc.access_list_id = old.access_list_id;
			}
		} else if (listOf(loc) !== listOf(old)) {
			return true;
		}
	}
	return false;
};

/**
 * @param   {{path: String, by: String, reason: String}} conflict  from findSnippetConflicts()
 * @returns {String} in English, for API errors and logs
 */
const describeSnippetConflict = (conflict) => {
	switch (conflict.reason) {
		case "server_location":
			return `location ${conflict.path} catches the requests to the snippet location "${conflict.by}"`;
		case "location":
			return `location ${conflict.path} takes requests away from location ${conflict.by}, which has snippets it doesn't have`;
		case "asset_cache":
			return `the asset cache location (Cache Assets) takes requests away from location ${conflict.by}, which has snippets of its own`;
		case "advanced_config":
			return `location ${conflict.path} in the host's advanced configuration takes requests away from ${conflict.by}, which has snippets it can't get`;
		case "server_part":
			return `location ${conflict.path} of a snippet's server part takes requests away from ${conflict.by}, which has snippets it doesn't have`;
		case "acme_challenge":
			return `location ${conflict.path} is within ${conflict.by.replace(/^\^~ /, "")}, which NPM serves for certificate renewals without any auth`;
		default:
			return `location ${conflict.path} doesn't get the host's snippets`;
	}
};

/**
 * @param   {Object} host  proxy host row
 * @returns {String[]} every snippet name the host or one of its locations uses
 */
const snippetNamesOfHost = (host) => {
	const names = normaliseSnippetList(host?.snippets);
	for (const loc of Array.isArray(host?.locations) ? host.locations : []) {
		for (const name of normaliseSnippetList(loc?.snippets)) {
			if (!names.includes(name)) {
				names.push(name);
			}
		}
	}
	return names;
};

export {
	ACME_CHALLENGE_PATH,
	ASSET_CACHE_PATH,
	advancedDefinesLocation,
	checkLabelAdvancedConfig,
	checkLocationAccessListChange,
	checkLocationSnippetChange,
	checkServerLocationShadowing,
	checkServerPartLocations,
	checkSnippetPart,
	describeSnippetConflict,
	expandHostSnippets,
	findSnippetConflicts,
	includeLine,
	isValidSnippetName,
	LABEL_DIRECTIVES,
	locationKey,
	locationKind,
	MAX_LABEL_CONFIG_BYTES,
	MAX_PART_BYTES,
	MAX_SNIPPETS_PER_LIST,
	NAME_PATTERN,
	nginxLocation,
	normaliseSnippetList,
	PARTS,
	readLocationArgs,
	regexLiteralPrefix,
	SNIPPETS_DIR,
	SNIPPETS_GUARD_MARKER,
	sameSnippetList,
	serverPartLocationArgs,
	serverPartLocations,
	snippetFile,
	snippetNamesOfHost,
	splitLabelSnippets,
};
