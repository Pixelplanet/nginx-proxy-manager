import { isValidHost, splitHostPath } from "./util.js";

const MAX_ITEMS = 500;
const SOURCE_PRIORITY = { docker: 0, dns: 1, history: 2 };

const validPort = (value) => {
	const port = Number.parseInt(value, 10);
	return port >= 1 && port <= 65535 ? port : null;
};

/**
 * Builds "history" candidates from rows the user can already see.
 *
 * @param   {object} rows
 * @param   {Array}  [rows.proxyHosts]  proxy_host rows (forward_host, forward_port, forward_scheme, locations)
 * @param   {Array}  [rows.streams]     stream rows (forwarding_host, forwarding_port)
 * @returns {Array<object>}
 */
const buildHistoryCandidates = ({ proxyHosts = [], streams = [] } = {}) => {
	/** @type {Map<string, {host: string, ports: Set<number>, schemes: Map<string, number>, users: Set<string>}>} */
	const map = new Map();

	const add = (rawHost, rawPort, scheme, usageKey) => {
		const { host } = splitHostPath(rawHost);
		if (!isValidHost(host)) {
			return;
		}
		const key = host.toLowerCase();
		let entry = map.get(key);
		if (!entry) {
			entry = { host, ports: new Set(), schemes: new Map(), users: new Set() };
			map.set(key, entry);
		}
		const port = validPort(rawPort);
		if (port) {
			entry.ports.add(port);
		}
		if (scheme === "http" || scheme === "https") {
			entry.schemes.set(scheme, (entry.schemes.get(scheme) || 0) + 1);
		}
		entry.users.add(usageKey);
	};

	for (const row of proxyHosts || []) {
		if (!row) {
			continue;
		}
		const usage = `proxy_host:${row.id}`;
		add(row.forward_host, row.forward_port, row.forward_scheme, usage);
		for (const location of Array.isArray(row.locations) ? row.locations : []) {
			if (location?.forward_host) {
				add(location.forward_host, location.forward_port, location.forward_scheme, usage);
			}
		}
	}

	for (const row of streams || []) {
		if (row?.forwarding_host) {
			add(row.forwarding_host, row.forwarding_port, null, `stream:${row.id}`);
		}
	}

	return [...map.values()].map((entry) => {
		const ports = [...entry.ports].sort((a, b) => a - b);
		let hintScheme = null;
		if (entry.schemes.size === 1) {
			hintScheme = [...entry.schemes.keys()][0];
		}
		return {
			host: entry.host,
			kind: "history",
			owner: null,
			source: "history",
			ports,
			hint_port: ports.length === 1 ? ports[0] : null,
			hint_scheme: hintScheme,
			network: null,
			state: null,
			ip: null,
			used_by: entry.users.size,
		};
	});
};

/**
 * Merges candidates from all providers and dedupes them by host (case-insensitive).
 * Priority docker > dns > history: the best source wins for kind/owner/source/network/state/ip/suggestion, ports
 * are unioned, hints fall back to lower-priority sources, used_by is kept from history.
 *
 * @param   {Array<Array<object>>} lists
 * @param   {number} [max]
 * @returns {Array<object>}
 */
const mergeCandidates = (lists, max = MAX_ITEMS) => {
	const all = lists
		.flat()
		.filter((item) => item && typeof item.host === "string" && item.host !== "")
		.sort((a, b) => (SOURCE_PRIORITY[a.source] ?? 9) - (SOURCE_PRIORITY[b.source] ?? 9));

	const merged = new Map();
	for (const item of all) {
		const key = item.host.toLowerCase();
		const existing = merged.get(key);
		if (!existing) {
			merged.set(key, {
				host: item.host,
				kind: item.kind || item.source,
				owner: item.owner ?? null,
				source: item.source,
				ports: [...(item.ports || [])],
				hint_port: item.hint_port ?? null,
				hint_scheme: item.hint_scheme ?? null,
				network: item.network ?? null,
				state: item.state ?? null,
				ip: item.ip ?? null,
				used_by: item.used_by || 0,
				...(item.suggestion ? { suggestion: item.suggestion } : {}),
			});
			continue;
		}
		existing.ports = [...new Set([...existing.ports, ...(item.ports || [])])].sort((a, b) => a - b);
		existing.hint_port = existing.hint_port ?? item.hint_port ?? null;
		existing.hint_scheme = existing.hint_scheme ?? item.hint_scheme ?? null;
		existing.network = existing.network ?? item.network ?? null;
		existing.state = existing.state ?? item.state ?? null;
		existing.ip = existing.ip ?? item.ip ?? null;
		existing.used_by = Math.max(existing.used_by, item.used_by || 0);
		if (!existing.suggestion && item.suggestion) {
			existing.suggestion = item.suggestion;
		}
	}

	const items = [...merged.values()];
	items.sort((a, b) => {
		const bySource = (SOURCE_PRIORITY[a.source] ?? 9) - (SOURCE_PRIORITY[b.source] ?? 9);
		if (bySource !== 0) {
			return bySource;
		}
		if (a.source === "history" && b.used_by !== a.used_by) {
			return b.used_by - a.used_by;
		}
		return a.host.localeCompare(b.host);
	});
	return items.slice(0, max);
};

/**
 * Drops the DNS discovery items of containers labelled npm.hide=true: DNS discovery can't read labels and would
 * suggest them again. Matched by name (case-insensitive) or by IP, which also catches a PTR name that differs
 * from the container's names. Docker items are already filtered, history items are hosts the user typed.
 *
 * @param   {Array<object>} items
 * @param   {{hosts: Set<string>, ips: Set<string>}|null} hidden  null: unknown (Docker discovery off or failed)
 * @returns {Array<object>}
 */
const excludeHidden = (items, hidden) => {
	if (!hidden || (!hidden.hosts?.size && !hidden.ips?.size)) {
		return items;
	}
	return items.filter(
		(item) =>
			item?.source !== "dns" ||
			!(
				(typeof item.host === "string" && hidden.hosts?.has(item.host.toLowerCase())) ||
				(item.ip && hidden.ips?.has(item.ip))
			),
	);
};

// Host types that can hold a domain name, in the order a match is reported (a proxy host can be opened
// instead, the others have to be changed before a proxy host can use the domain)
const HOST_TYPES = [
	["proxy_host", "proxyHosts"],
	["redirection_host", "redirectionHosts"],
	["dead_host", "deadHosts"],
];

/**
 * Returns copies of the items whose label suggestion points at a host that already serves one of its domains
 * (`existing_host_id` + `existing_host_type`). A proxy host wins over a redirection host, which wins over a
 * 404 host. The input items (shared by the discovery cache) are not changed.
 *
 * A container with an npm.path label is never marked: its npm.domain names say which host it is a custom
 * location of (e.g. the API under /api/ of the frontend's domain), so a host with those domains is where it
 * belongs, not a conflict.
 *
 * @param   {Array<object>} items
 * @param   {object}        [hosts]  non-deleted rows the user can see (id, domain_names) per host type
 * @param   {Array<object>} [hosts.proxyHosts]
 * @param   {Array<object>} [hosts.redirectionHosts]
 * @param   {Array<object>} [hosts.deadHosts]
 * @returns {Array<object>}
 */
const markExistingHosts = (items, hosts = {}) => {
	const byDomain = new Map();
	for (const [type, key] of HOST_TYPES) {
		for (const row of hosts?.[key] || []) {
			for (const domain of Array.isArray(row?.domain_names) ? row.domain_names : []) {
				const name = `${domain ?? ""}`.trim().toLowerCase();
				if (name && !byDomain.has(name)) {
					byDomain.set(name, { id: row.id, type });
				}
			}
		}
	}
	// best match over all the suggestion's domains: the earliest host type
	const rank = (m) => HOST_TYPES.findIndex(([type]) => type === m.type);
	return items.map((item) => {
		if (!item.suggestion) {
			return item;
		}
		let match = null;
		for (const d of item.suggestion.location_path ? [] : item.suggestion.domain_names || []) {
			const m = byDomain.get(d.toLowerCase());
			if (m && (!match || rank(m) < rank(match))) {
				match = m;
			}
		}
		return {
			...item,
			suggestion: {
				...item.suggestion,
				domain_names: [...(item.suggestion.domain_names || [])],
				ignored_domains: [...(item.suggestion.ignored_domains || [])],
				...(Array.isArray(item.suggestion.ignored_paths)
					? { ignored_paths: [...item.suggestion.ignored_paths] }
					: {}),
				existing_host_id: match ? match.id : null,
				existing_host_type: match ? match.type : null,
			},
		};
	});
};

/**
 * What a user may see of the npm.snippets and npm.advanced_config labels, per request (the discovery cache is
 * shared by all users). Returns copies, the input items are not changed.
 *
 * - snippets: for admins the names from the label that name an existing snippet; the others are added to
 *   ignored_snippets. For anyone else both are empty (only admins may put snippets on a host) and
 *   snippets_admin_only says that the label asks for some.
 * - advanced_config: the label's text, for admins only and only when it passed the checks of
 *   parseLabelAdvancedConfig() (docker.js). advanced_config_status says why it is missing: disabled
 *   (NPM_LABEL_ADVANCED_CONFIG is off), admin_only, too_long, unbalanced_braces, invalid, not_allowed (with
 *   the first directive that isn't on the label's allowlist in advanced_config_directive, admins only); null
 *   without the label.
 *
 * @param   {Array<object>} items
 * @param   {object}        ctx
 * @param   {boolean}       ctx.isAdmin
 * @param   {Set<string>}   ctx.snippetNames  names of the existing snippets (admins only)
 * @returns {Array<object>}
 */
const applyLabelPolicy = (items, { isAdmin, snippetNames }) =>
	items.map((item) => {
		if (!item.suggestion) {
			return item;
		}
		const { label_advanced_config: labelConfig, ...rest } = item.suggestion;
		const requested = Array.isArray(rest.snippets) ? rest.snippets : [];
		const invalid = Array.isArray(rest.ignored_snippets) ? rest.ignored_snippets : [];
		let status = labelConfig ? labelConfig.status : null;
		if (status === "ok" && !isAdmin) {
			status = "admin_only";
		}
		return {
			...item,
			suggestion: {
				...rest,
				snippets: isAdmin ? requested.filter((name) => snippetNames.has(name)) : [],
				ignored_snippets: isAdmin ? [...invalid, ...requested.filter((name) => !snippetNames.has(name))] : [],
				snippets_admin_only: !isAdmin && requested.length + invalid.length > 0,
				advanced_config: status === "ok" ? labelConfig.text : null,
				advanced_config_status: status,
				advanced_config_directive: isAdmin && status === "not_allowed" ? labelConfig.directive || null : null,
			},
		};
	});

export { applyLabelPolicy, buildHistoryCandidates, excludeHidden, MAX_ITEMS, markExistingHosts, mergeCandidates };
