// Nginx snippets in the proxy host form: admin-only selects for the host and its custom locations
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

const chips = (selector: string) =>
	Array.from(document.querySelectorAll(`${selector} .react-select__multi-value__label`)).map((e) => e.textContent);
const hostSnippets = () => chips("[data-testid=snippets-field]");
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
				{ path: "/admin", forward_scheme: "http", forward_host: "adm", forward_port: 80, snippets: ["authelia"] },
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
				nginx_snippets: { applied: [], missing: ["ghost", "sso"], unplaced: ["authelia"], blocked: ["sso", "authelia"] },
			},
		} as any;
		await open();
		const status = screen.getByTestId("snippets-status");
		expect(screen.getByTestId("snippets-blocked")).toHaveTextContent(
			"Every request to this host gets a 503: its snippet sso, authelia is missing",
		);
		expect(status).toHaveTextContent("The location part of authelia applies nowhere");
		// a location's missing snippet, not the host's
		expect(status).toHaveTextContent("Custom locations that use ghost are not served (503)");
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
