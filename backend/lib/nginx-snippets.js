/**
 * Named nginx config snippets: admin-managed pieces of nginx configuration that proxy hosts and their custom
 * locations include by name, eg. the two halves of an SSO setup with an auth proxy (Authelia, Authentik):
 *
 * - the server part (an internal `location /internal/authelia { ... }` the auth_request goes to) is included at
 *   server level of every host that uses the snippet, on the host or on one of its custom locations
 * - the location part (`auth_request ...; error_page 401 =302 ...; proxy_set_header Remote-User ...;`) is
 *   included in each proxied location that uses it: the host's main location (the generated `location /`, or a
 *   custom location at `/` that takes its place) for the host's snippets, a custom location for its own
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
import { bracesBalanced, parseLocationPath } from "./nginx-locations.js";
import { scanNginxConfig } from "./nginx-tokenize.js";

const SNIPPETS_DIR = "/data/nginx/snippets";
const NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const MAX_SNIPPETS_PER_LIST = 20;
// stored text of one part
const MAX_PART_LENGTH = 64 * 1024;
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
 * Checks one part of a snippet before it is saved. The same file directive rules as advanced config apply
 * (lib/nginx-advanced.js), and the braces must be balanced as nginx reads them (a part is included on its own:
 * an unclosed block would swallow the rest of the host's config).
 *
 * @param   {String} text
 * @returns {{code: String, reason: String}|null} null when the part may be saved
 */
const checkSnippetPart = (text) => {
	const value = `${text ?? ""}`;
	if (value.length > MAX_PART_LENGTH) {
		return { code: "too_long", reason: `it is longer than ${MAX_PART_LENGTH} characters` };
	}
	if (!bracesBalanced(value)) {
		return { code: "unbalanced_braces", reason: "its braces { } are not balanced" };
	}
	const forbidden = findForbiddenFileDirective(value);
	if (forbidden) {
		return { code: "forbidden_directive", reason: forbidden.reason };
	}
	return null;
};

/**
 * The only directives the npm.advanced_config label may use, each as a flat statement (`name args;`) at the top
 * level. The label comes from whoever can start containers, not from an admin, so it is limited to what changes
 * how the host talks to its own upstream and what it answers, never what nginx reads, writes or runs:
 *
 * - request and response headers: proxy_set_header, proxy_hide_header, proxy_pass_header, add_header and the
 *   headers-more directives (more_set_headers, more_clear_headers, more_set_input_headers,
 *   more_clear_input_headers). A client can send any request header itself; an auth snippet's own
 *   proxy_set_header lines stay in place.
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
	"proxy_set_header",
	"proxy_hide_header",
	"proxy_pass_header",
	"add_header",
	"more_set_headers",
	"more_clear_headers",
	"more_set_input_headers",
	"more_clear_input_headers",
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
 * - location parts of the host's snippets that apply nowhere (unplaced, see below) block the host as well; a
 *   save that would cause this is refused, see internalHost.assertSnippetsPlaced()
 *
 * - server parts: of the host's snippets and of every location's that is not switched off, each once
 * - location parts: the host's snippets go into its main location: the generated `location /`
 *   (npm_snippets_location, see templates/proxy_host.conf) or the custom location at `/` that replaces it (with
 *   that location's own snippets after them). When the host's own advanced config defines `location /`, they
 *   apply nowhere and are listed as unplaced (shown in the UI). A location's own snippets go into that location.
 *
 * @param   {Object}   host       proxy host row (advanced_config, snippets, locations)
 * @param   {Map<String, Object>} snippets  the existing snippets by name ({server_config, location_config})
 * @param   {Object}   [opts]
 * @param   {boolean}  [opts.advancedHasDefaultLocation]  the host's advanced config defines `location /`
 * @returns {Object} a copy with advanced_config, locations, npm_snippets_location, npm_snippets_blocked and
 *          npm_snippets ({applied, missing, unplaced, blocked}: blocked = the host's missing and unplaced names,
 *          empty unless the whole host is blocked) set
 */
const expandHostSnippets = (host, snippets, opts = {}) => {
	const out = Object.assign({}, host);
	const hostNames = normaliseSnippetList(host.snippets);
	const locations = Array.isArray(host.locations) ? host.locations : [];
	const missing = [];
	const applied = [];
	const known = (name) => {
		if (snippets.has(name)) {
			return true;
		}
		if (!missing.includes(name)) {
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

	const hostLocationNames = hostNames.filter((name) => snippets.has(name) && hasPart(snippets.get(name), "location"));
	// the custom location at `/` that takes the place of the generated one, see generateConfig()
	const rootIndex = locations.findIndex(
		(loc) => loc && loc.enabled !== false && parseLocationPath(loc.path).normalised === "/",
	);
	let placed = false;
	out.locations = locations.map((loc, index) => {
		if (!loc || typeof loc !== "object") {
			return loc;
		}
		const all = normaliseSnippetList(loc.snippets);
		const names = all.filter((name) => known(name));
		const absent = loc.enabled === false ? [] : all.filter((name) => !names.includes(name));
		const merged =
			index === rootIndex
				? [...hostLocationNames, ...names.filter((n) => !hostLocationNames.includes(n))]
				: names;
		if (index === rootIndex && hostLocationNames.length) {
			placed = true;
		}
		const lines = merged
			.filter((name) => hasPart(snippets.get(name), "location"))
			.map((name) => includeLine(name, "location"));
		const changes = {};
		if (lines.length) {
			changes.advanced_config = appendLines(loc.advanced_config, lines);
		}
		if (absent.length) {
			changes.npm_missing_snippets = absent;
		}
		return Object.keys(changes).length ? Object.assign({}, loc, changes) : loc;
	});

	let mainLines = [];
	if (rootIndex === -1 && !opts.advancedHasDefaultLocation) {
		mainLines = hostLocationNames.map((name) => includeLine(name, "location"));
		placed = hostLocationNames.length > 0;
	}
	out.npm_snippets_location = mainLines.length ? `${mainLines.join("\n    ")}` : "";
	const unplaced = placed ? [] : hostLocationNames;
	const blocked = [...hostNames.filter((name) => !snippets.has(name)), ...unplaced];
	out.npm_snippets_blocked = blocked.length > 0;
	out.npm_snippets = {
		applied,
		missing,
		unplaced,
		blocked,
	};
	out.npm_snippets_expanded = true;
	return out;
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
	checkLabelAdvancedConfig,
	checkSnippetPart,
	expandHostSnippets,
	includeLine,
	isValidSnippetName,
	LABEL_DIRECTIVES,
	MAX_LABEL_CONFIG_BYTES,
	MAX_PART_LENGTH,
	MAX_SNIPPETS_PER_LIST,
	NAME_PATTERN,
	normaliseSnippetList,
	PARTS,
	sameSnippetList,
	SNIPPETS_DIR,
	snippetFile,
	snippetNamesOfHost,
	splitLabelSnippets,
};
