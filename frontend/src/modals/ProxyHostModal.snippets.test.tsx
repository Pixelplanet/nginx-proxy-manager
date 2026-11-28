// Nginx snippets in the proxy host form: admin-only selects for the host and its custom locations, and what the
// npm.snippets / npm.advanced_config labels of a picked container fill in (admins, new hosts, free fields only)
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import EasyModal from "ez-modal-react";
import { LocaleProvider } from "src/context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { showProxyHostModal } from "./ProxyHostModal";

const host = {
	id: 1,
	created_on: "2026-01-01 00:00:00",
	modified_on: "2026-01-01 00:00:00",
	owner_user_id: 1,
	domain_names: ["a.example.com"],
	forward_scheme: "http",
	forward_host: "app",
	forward_port: 80,
	access_list_id: 0,
	certificate_id: 0,
	ssl_forced: false,
	caching_enabled: false,
	block_exploits: false,
	advanced_config: "",
	meta: {},
	allow_websocket_upgrade: false,
	http2_support: false,
	enabled: true,
	locations: [] as any[],
	snippets: [] as string[],
	hsts_enabled: false,
	hsts_subdomains: false,
};

const me = {
	id: 1,
	name: "Admin",
	nickname: "admin",
	email: "admin@example.com",
	roles: ["admin"],
	permissions: {
		visibility: "all",
		proxy_hosts: "manage",
		redirection_hosts: "manage",
		dead_hosts: "manage",
		streams: "manage",
		access_lists: "manage",
		certificates: "manage",
	},
};
const user = { ...me, id: 2, name: "User", nickname: "user", email: "user@example.com", roles: [] as string[] };

const snippetRows = [
	{ id: 1, name: "authelia", description: "SSO", server_config: "", location_config: "", used_by: 0, hosts: [] },
	{ id: 2, name: "headers", description: "", server_config: "", location_config: "", used_by: 0, hosts: [] },
];

let currentUser: typeof me = me;
let currentHost: typeof host = host;
let candidateItems: any[] = [];
let putBodies: any[] = [];
let postBodies: any[] = [];
let snippetRequests = 0;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

beforeEach(() => {
	currentUser = me;
	currentHost = host;
	candidateItems = [];
	putBodies = [];
	postBodies = [];
	snippetRequests = 0;
	vi.stubGlobal(
		"fetch",
		vi.fn<typeof fetch>(async (input, init) => {
			const url = String(input);
			if (init?.method === "PUT" && url.startsWith("/api/nginx/proxy-hosts/1")) {
				putBodies.push(JSON.parse(String(init.body)));
				return json({ ...host, meta: { nginx_online: true } });
			}
			if (init?.method === "POST" && url === "/api/nginx/proxy-hosts") {
				postBodies.push(JSON.parse(String(init.body)));
				return json({ ...host, id: 9, meta: { nginx_online: true } }, 201);
			}
			if (url.startsWith("/api/nginx/snippets")) {
				snippetRequests++;
				return json(snippetRows);
			}
			if (url.startsWith("/api/upstreams/candidates")) {
				return json({
					providers: {
						docker: { status: "ok", code: null, message: null },
						dns: { status: "ok", code: null, message: null },
						history: { status: "ok", code: null, message: null },
					},
					items: candidateItems,
					generated_at: "2026-11-28T10:00:00Z",
				});
			}
			if (url.startsWith("/api/users/me")) return json(currentUser);
			if (url.startsWith("/api/nginx/proxy-hosts/1")) return json(currentHost);
			if (url.startsWith("/api/nginx/access-lists") || url.startsWith("/api/nginx/certificates")) return json([]);
			return json({});
		}),
	);
	vi.stubGlobal(
		"confirm",
		vi.fn(() => true),
	);
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

const open = async (id: number | "new" = 1) => {
	render(
		<QueryClientProvider client={new QueryClient()}>
			<LocaleProvider>
				<EasyModal.Provider />
			</LocaleProvider>
		</QueryClientProvider>,
	);
	await act(async () => {
		showProxyHostModal(id);
	});
	await screen.findByRole("tablist");
};

const container = (name: string, suggestion: Record<string, unknown> = {}) => ({
	host: name,
	kind: "container",
	owner: null,
	source: "docker",
	ports: [3000],
	hint_port: 3000,
	hint_scheme: null,
	network: "npm_default",
	state: "running",
	ip: null,
	used_by: 0,
	suggestion: {
		domain_names: [`${name}.example.com`],
		forward_scheme: "http",
		forward_host: name,
		forward_port: 3000,
		allow_websocket_upgrade: false,
		block_exploits: false,
		caching_enabled: false,
		http2_support: false,
		ignored_domains: [],
		snippets: [],
		ignored_snippets: [],
		snippets_admin_only: false,
		advanced_config: null,
		advanced_config_status: null,
		advanced_config_directive: null,
		existing_host_id: null,
		existing_host_type: null,
		...suggestion,
	},
});

const sso = container("wiki", {
	snippets: ["authelia"],
	ignored_snippets: ["ghost"],
	advanced_config: "client_max_body_size 1g;",
	advanced_config_status: "ok",
});

const pick = async (name: string, inputId = "forwardHost") => {
	const input = document.getElementById(inputId) as HTMLInputElement;
	fireEvent.focus(input);
	fireEvent.keyDown(input, { key: "ArrowDown", code: "ArrowDown" });
	fireEvent.click(await screen.findByText(name, { selector: ".react-select__option strong" }));
};

const chips = (selector: string) =>
	Array.from(document.querySelectorAll(`${selector} .react-select__multi-value__label`)).map((e) => e.textContent);
const hostSnippets = () => chips("[data-testid=snippets-field]");
const configEditor = () => document.querySelector("textarea[name=advancedConfig]") as HTMLTextAreaElement;
const advancedConfig = () => configEditor()?.value;
const save = async (bodies: () => any[]) => {
	fireEvent.click(screen.getByRole("button", { name: "Save" }));
	await waitFor(() => expect(bodies()).toHaveLength(1));
	return bodies()[0];
};

describe("snippets on the proxy host form", () => {
	it("offers admins a select for the host and sends the chosen names", async () => {
		currentHost = { ...host, snippets: ["authelia"] };
		await open();
		const field = document.getElementById("snippets") as HTMLInputElement;
		expect(field).not.toBeNull();
		expect(hostSnippets()).toEqual(["authelia"]);
		fireEvent.keyDown(field, { key: "ArrowDown", code: "ArrowDown" });
		fireEvent.click(await screen.findByText("headers", { selector: ".react-select__option code" }));
		expect(hostSnippets()).toEqual(["authelia", "headers"]);

		const body = await save(() => putBodies);
		expect(body.snippets).toEqual(["authelia", "headers"]);
	});

	it("shows users who aren't admins the names only, never asks for the list and leaves them out of a save", async () => {
		currentUser = user;
		currentHost = {
			...host,
			snippets: ["authelia"],
			locations: [
				{
					path: "/admin",
					forward_scheme: "http",
					forward_host: "adm",
					forward_port: 80,
					snippets: ["authelia"],
				},
			],
		};
		await open();
		expect(document.getElementById("snippets")).toBeNull();
		expect(screen.getByTestId("snippets-readonly")).toHaveTextContent("authelia");
		expect(snippetRequests).toBe(0);

		fireEvent.change(document.getElementById("forwardPort") as HTMLInputElement, { target: { value: "8081" } });
		const body = await save(() => putBodies);
		expect(body).not.toHaveProperty("snippets");
		// the location's are sent as loaded, the backend refuses a change
		expect(body.locations[0].snippets).toEqual(["authelia"]);
	});

	it("shows that the host isn't served without its snippets, and which locations aren't", async () => {
		currentHost = {
			...host,
			snippets: ["authelia", "sso"],
			meta: {
				nginx_snippets: {
					applied: [],
					missing: ["ghost", "sso"],
					unplaced: ["authelia"],
					blocked: ["sso", "authelia"],
				},
			},
		} as any;
		await open();
		const status = screen.getByTestId("snippets-status");
		expect(screen.getByTestId("snippets-blocked")).toHaveTextContent(
			"Every request to this host gets a 503: its snippet sso, authelia is missing",
		);
		expect(status).toHaveTextContent("The location part of authelia can't cover the whole host");
		// a location's missing snippet, not the host's
		expect(status).toHaveTextContent("Custom locations that use ghost are not served (503)");
	});

	it("names a snippet whose server part has a location without ^~ or = (saved before that was refused)", async () => {
		currentHost = {
			...host,
			snippets: ["legacy"],
			meta: {
				nginx_snippets: { applied: [], missing: [], unplaced: [], refused: ["legacy"], blocked: ["legacy"] },
			},
		} as any;
		await open();
		expect(screen.getByTestId("snippets-refused")).toHaveTextContent(
			"Every request to this host gets a 503: the server part of the snippet legacy defines a location without ^~ or =",
		);
		// not repeated as missing
		expect(screen.queryByTestId("snippets-blocked")).toBeNull();
	});

	it("names the locations that would serve requests without the snippets that protect them", async () => {
		currentHost = {
			...host,
			meta: {
				nginx_snippets: {
					applied: ["authelia"],
					missing: [],
					unplaced: [],
					refused: [],
					blocked: [],
					shadowed: [
						{
							path: '"=/internal/authelia/authz"',
							by: "location ^~ /internal/authelia/authz",
							reason: "server_location",
						},
						{ path: '"~^/admin"', by: "/admin", reason: "location" },
						{ path: "~ ^/admin/x", by: "/admin", reason: "advanced_config" },
						{ path: "^~ /admin/api", by: "/admin", reason: "server_part" },
						{
							path: "/.well-known/acme-challenge/x",
							by: "^~ /.well-known/acme-challenge/",
							reason: "acme_challenge",
						},
					],
				},
			},
		} as any;
		await open();
		const shadowed = screen.getAllByTestId("snippets-shadowed");
		expect(shadowed).toHaveLength(5);
		expect(shadowed[0]).toHaveTextContent(
			'Location "=/internal/authelia/authz" is left out: it would catch the requests to the snippet\'s location ^~ /internal/authelia/authz',
		);
		expect(shadowed[1]).toHaveTextContent('Location "~^/admin" answers 503: it would take requests away from /admin');
		expect(shadowed[2]).toHaveTextContent(
			"Every request to this host gets a 503: location ~ ^/admin/x in the advanced configuration would take requests away from /admin",
		);
		expect(shadowed[3]).toHaveTextContent(
			"Every request to this host gets a 503: location ^~ /admin/api of a snippet's server part would take requests away from /admin",
		);
		expect(shadowed[4]).toHaveTextContent(
			"Location /.well-known/acme-challenge/x answers 503: it is within ^~ /.well-known/acme-challenge/",
		);
	});

	it("offers admins a select on each custom location", async () => {
		currentHost = {
			...host,
			locations: [{ path: "/admin", forward_scheme: "http", forward_host: "adm", forward_port: 80 }],
		};
		await open();
		fireEvent.click(screen.getByRole("tab", { name: "Custom Locations" }));
		const card = screen.getByTestId("location-card-0");
		fireEvent.click(within(card).getByRole("button", { expanded: false }));
		const input = within(card).getByLabelText("Snippets", { selector: "input" });
		fireEvent.keyDown(input, { key: "ArrowDown", code: "ArrowDown" });
		fireEvent.click(await screen.findByText("authelia", { selector: ".react-select__option code" }));

		const body = await save(() => putBodies);
		expect(body.locations[0].snippets).toEqual(["authelia"]);
	});
});

describe("npm.snippets and npm.advanced_config labels", () => {
	it("fill the snippets and the advanced config of a new host, with a warning banner", async () => {
		candidateItems = [sso];
		await open("new");
		await pick("wiki");

		expect(hostSnippets()).toEqual(["authelia"]);
		// on the Details tab and above the editor on the Advanced tab
		const banners = screen.getAllByTestId("label-config-banner");
		expect(banners).toHaveLength(2);
		expect(banners[0]).toHaveTextContent("Advanced configuration from the container label of wiki");
		expect(screen.getByTestId("ignored-snippets")).toHaveTextContent("ghost");

		const body = await save(() => postBodies);
		expect(body.snippets).toEqual(["authelia"]);
		expect(body.advanced_config).toBe("client_max_body_size 1g;");
	});

	it("never overwrite what the user set, and the banner goes once the config is edited", async () => {
		candidateItems = [sso];
		await open("new");
		fireEvent.click(document.getElementById("tab-link-advanced") as HTMLElement);
		fireEvent.change(configEditor(), {
			target: { value: "proxy_read_timeout 1h;" },
		});
		fireEvent.click(document.getElementById("tab-link-details") as HTMLElement);
		await pick("wiki");
		expect(advancedConfig()).toBe("proxy_read_timeout 1h;");
		expect(screen.queryByTestId("label-config-banner")).toBeNull();
		// the snippets field was still free
		expect(hostSnippets()).toEqual(["authelia"]);
	});

	it("remove the banner when the filled-in config is changed", async () => {
		candidateItems = [sso];
		await open("new");
		await pick("wiki");
		expect(screen.getAllByTestId("label-config-banner")[0]).toBeInTheDocument();
		fireEvent.click(document.getElementById("tab-link-advanced") as HTMLElement);
		fireEvent.change(configEditor(), {
			target: { value: "client_max_body_size 2g;" },
		});
		expect(screen.queryByTestId("label-config-banner")).toBeNull();
	});

	it("change nothing on a host being edited", async () => {
		candidateItems = [sso];
		await open(1);
		await pick("wiki");
		expect(hostSnippets()).toEqual([]);
		expect(screen.queryByTestId("label-config-banner")).toBeNull();
	});

	it("tell users who aren't admins that an admin has to add the snippets", async () => {
		currentUser = user;
		candidateItems = [container("wiki", { snippets_admin_only: true, advanced_config_status: "admin_only" })];
		await open("new");
		await pick("wiki");
		expect(screen.getByTestId("snippets-admin-only")).toBeVisible();
		expect(screen.getByTestId("advanced-config-ignored")).toHaveTextContent("only an admin can use it");
		const body = await save(() => postBodies);
		expect(body).not.toHaveProperty("snippets");
		expect(body).not.toHaveProperty("advanced_config");
	});

	it("say why npm.advanced_config was not used", async () => {
		candidateItems = [
			container("wiki", { advanced_config_status: "not_allowed", advanced_config_directive: "location" }),
		];
		await open("new");
		await pick("wiki");
		expect(screen.getByTestId("advanced-config-ignored")).toHaveTextContent(
			"location is not on the list of directives a label may use",
		);
	});

	it("fill a ready-made location of an npm.path container with its snippets and config", async () => {
		candidateItems = [
			{
				...container("shop-api", {
					domain_names: ["a.example.com"],
					location_path: "/api/",
					location_forward_path: "/",
					ignored_paths: [],
					snippets: ["authelia"],
					advanced_config: "proxy_read_timeout 1h;",
					advanced_config_status: "ok",
				}),
			},
		];
		await open(1);
		fireEvent.click(await screen.findByRole("button", { name: /ready-made/ }));
		const panel = screen.getByTestId("location-suggestions");
		fireEvent.click(within(panel).getByRole("button", { name: /^Add/ }));
		expect(screen.getByTestId("label-config-banner")).toHaveTextContent("shop-api");

		const body = await save(() => putBodies);
		expect(body.locations[0]).toMatchObject({
			path: "/api/",
			snippets: ["authelia"],
			advanced_config: "proxy_read_timeout 1h;",
		});
		// the host itself got none of them
		expect(body.snippets).toEqual([]);
	});
});
