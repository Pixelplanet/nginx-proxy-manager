// The admin-only Snippets page and its create / edit modal
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import EasyModal from "ez-modal-react";
import { LocaleProvider } from "src/context";
import { showNginxSnippetModal } from "src/modals";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Snippets from "./index";

const admin = {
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
const user = { ...admin, id: 2, roles: [] as string[] };

const rows = [
	{
		id: 1,
		created_on: "2026-11-28 10:00:00",
		modified_on: "2026-11-28 10:00:00",
		owner_user_id: 1,
		name: "authelia",
		description: "SSO through Authelia",
		server_config: "location ^~ /internal/authelia/authz { internal; }",
		location_config: "auth_request /internal/authelia/authz;",
		meta: {},
		used_by: 1,
		hosts: [{ id: 3, domain_names: ["app.example.com"], on_host: true, locations: [] }],
	},
];

let me: typeof admin = admin;
let requests: { method: string; url: string; body: any }[] = [];
let testAnswer: any = { ok: true, nginx_err: null, nginx_details: null, hosts: [] };
let saveAnswer: { status: number; body: any } | null = null;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

beforeEach(() => {
	me = admin;
	requests = [];
	testAnswer = { ok: true, nginx_err: null, nginx_details: null, hosts: [] };
	saveAnswer = null;
	vi.stubGlobal(
		"fetch",
		vi.fn<typeof fetch>(async (input, init) => {
			const url = String(input);
			const method = init?.method || "GET";
			requests.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : null });
			if (url.startsWith("/api/users/me")) return json(me);
			if (url === "/api/nginx/snippets/test") return json(testAnswer);
			if (method === "POST" && url === "/api/nginx/snippets") {
				return saveAnswer ? json(saveAnswer.body, saveAnswer.status) : json({ ...rows[0], id: 2 }, 201);
			}
			if (method === "DELETE") {
				return json(
					{
						error: {
							code: 409,
							message: "in use",
							message_i18n: "snippets.in-use",
							details: {
								kind: "snippet_in_use",
								name: "authelia",
								hosts: [{ id: 3, domain_names: ["app.example.com"] }],
							},
						},
					},
					409,
				);
			}
			if (url.startsWith("/api/nginx/snippets")) return json(rows);
			return json({});
		}),
	);
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

const renderPage = () =>
	render(
		<QueryClientProvider client={new QueryClient()}>
			<LocaleProvider>
				<Snippets />
				<EasyModal.Provider />
			</LocaleProvider>
		</QueryClientProvider>,
	);

describe("Snippets page", () => {
	it("lists the snippets with the hosts that use them, for admins", async () => {
		renderPage();
		expect(await screen.findByText("authelia")).toBeInTheDocument();
		expect(screen.getByText("SSO through Authelia")).toBeInTheDocument();
		const usedBy = screen.getByTestId("snippet-used-by");
		expect(usedBy).toHaveTextContent("1 Proxy Host");
		expect(usedBy).toHaveAttribute("title", "app.example.com");
	});

	it("is refused to users who aren't admins, without asking for the snippets", async () => {
		me = user;
		renderPage();
		expect(await screen.findByText("You do not have access to view this.")).toBeInTheDocument();
		expect(requests.some((r) => r.url.startsWith("/api/nginx/snippets"))).toBe(false);
	});

	it("names the hosts when a snippet in use can't be deleted", async () => {
		renderPage();
		await screen.findByText("authelia");
		fireEvent.click(screen.getByText("Delete"));
		fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
		expect(await screen.findByText(/This snippet is used by app\.example\.com/)).toBeInTheDocument();
	});
});

const openModal = async () => {
	render(
		<QueryClientProvider client={new QueryClient()}>
			<LocaleProvider>
				<EasyModal.Provider />
			</LocaleProvider>
		</QueryClientProvider>,
	);
	await act(async () => {
		showNginxSnippetModal("new");
	});
	return (await screen.findByLabelText(/^Name/)) as HTMLInputElement;
};

describe("Snippet modal", () => {
	it("checks the name before anything is sent", async () => {
		const name = await openModal();
		fireEvent.change(name, { target: { value: "Bad Name" } });
		fireEvent.click(screen.getByRole("button", { name: "Test" }));
		expect(await screen.findByText(/Use only lower case letters/)).toBeInTheDocument();
		expect(requests.some((r) => r.url.startsWith("/api/nginx/snippets"))).toBe(false);
	});

	it("tests the snippet without saving it", async () => {
		const name = await openModal();
		fireEvent.change(name, { target: { value: "authelia" } });
		fireEvent.click(screen.getByRole("button", { name: "Test" }));
		expect(await screen.findByTestId("snippet-test-result")).toHaveTextContent("nginx accepts the snippet");
		const sent = requests.find((r) => r.url === "/api/nginx/snippets/test");
		expect(sent?.body).toMatchObject({ name: "authelia", server_config: "", location_config: "" });
		expect(requests.some((r) => r.method === "POST" && r.url === "/api/nginx/snippets")).toBe(false);
	});

	it("shows where nginx rejected the snippet in a test", async () => {
		testAnswer = {
			ok: false,
			nginx_err: 'Snippet "authelia" server part: unknown directive "internall" (line 2).',
			nginx_details: {
				kind: "nginx_config",
				scope: "global",
				context: "snippet",
				snippet_name: "authelia",
				area: "snippet_server",
				relative_line: 2,
				detail: 'Unknown directive "internall"',
			},
			hosts: [],
		};
		const name = await openModal();
		fireEvent.change(name, { target: { value: "authelia" } });
		fireEvent.click(screen.getByRole("button", { name: "Test" }));
		expect(await screen.findByTestId("snippet-test-result")).toHaveTextContent(
			'Error in the server part of the snippet "authelia", line 2',
		);
	});

	it("words a part that can't be saved, and a location part that can't cover a host", async () => {
		saveAnswer = {
			status: 400,
			body: {
				error: {
					code: 400,
					message: "Server part: its braces { } are not balanced.",
					details: { kind: "snippet_part", part: "server", code: "unbalanced_braces", detail: "x" },
				},
			},
		};
		const name = await openModal();
		fireEvent.change(name, { target: { value: "authelia" } });
		fireEvent.click(screen.getByRole("button", { name: "Save" }));
		expect(await screen.findByText("Server part: its curly braces are not balanced")).toBeInTheDocument();

		// a location without ^~ or =: the hint and the location line as the server read it
		saveAnswer = {
			status: 400,
			body: {
				error: {
					code: 400,
					message: "Server part: location /internal/authelia/authz: ...",
					details: {
						kind: "snippet_part",
						part: "server",
						code: "location_modifier",
						detail: "location /internal/authelia/authz",
					},
				},
			},
		};
		fireEvent.click(screen.getByRole("button", { name: "Save" }));
		expect(await screen.findByText(/^Server part: a location in it needs the modifier \^~ or =/)).toBeInTheDocument();
		expect(screen.getByText("location /internal/authelia/authz")).toBeInTheDocument();

		saveAnswer = {
			status: 400,
			body: {
				error: {
					code: 400,
					message: "The location part ... can't cover ...",
					message_i18n: "snippets.unplaced-hosts",
					details: {
						kind: "snippet_unplaced",
						snippet_name: "authelia",
						hosts: [{ id: 4, domain_names: ["own-root.example.com"] }],
					},
				},
			},
		};
		fireEvent.click(screen.getByRole("button", { name: "Save" }));
		expect(await screen.findByText(/The location part can't cover own-root\.example\.com/)).toBeInTheDocument();
	});

	it("shows where nginx rejected the snippet on save", async () => {
		saveAnswer = {
			status: 400,
			body: {
				error: {
					code: 400,
					message: 'Snippet "authelia" location part: unknown directive "auth_requestt" (line 2).',
					details: {
						kind: "nginx_config",
						scope: "global",
						context: "snippet",
						snippet_name: "authelia",
						area: "snippet_location",
						relative_line: 2,
						detail: 'Unknown directive "auth_requestt"',
						nginx_output: "nginx: [emerg] unknown directive",
					},
				},
			},
		};
		const name = await openModal();
		fireEvent.change(name, { target: { value: "authelia" } });
		fireEvent.click(screen.getByRole("button", { name: "Save" }));
		const error = await screen.findByTestId("nginx-error");
		expect(error).toHaveTextContent('Error in the location part of the snippet "authelia", line 2');
		expect(error).toHaveTextContent('Unknown directive "auth_requestt"');
		await waitFor(() => expect(screen.getByLabelText(/^Name/)).toBeInTheDocument());
	});
});
