// The free-field rules for npm.snippets / npm.advanced_config (see labelExtrasFill)
import type { UpstreamCandidate, UpstreamSuggestion } from "src/api/backend";
import { describe, expect, it } from "vitest";
import { locationFromCandidate, locationLabelFill } from "./LocationSuggestions";
import { labelAdvancedConfig, labelExtrasFill, labelPrefill } from "./UpstreamField";

const suggestion = (extra: Partial<UpstreamSuggestion> = {}): UpstreamSuggestion => ({
	domainNames: ["app.example.com"],
	forwardScheme: "http",
	forwardHost: "app",
	forwardPort: 80,
	allowWebsocketUpgrade: false,
	blockExploits: false,
	cachingEnabled: false,
	http2Support: false,
	ignoredDomains: [],
	existingHostId: null,
	existingHostType: null,
	snippets: ["authelia"],
	advancedConfig: "client_max_body_size 1g;",
	advancedConfigStatus: "ok",
	...extra,
});
const candidate = (extra: Partial<UpstreamSuggestion> = {}): UpstreamCandidate =>
	({
		host: "api",
		kind: "container",
		owner: null,
		source: "docker",
		ports: [8080],
		hintPort: 8080,
		hintScheme: null,
		network: null,
		state: "running",
		ip: null,
		usedBy: 0,
		suggestion: suggestion({ locationPath: "/api/", ...extra }),
	}) as UpstreamCandidate;

describe("labelExtrasFill", () => {
	it("fills free fields only", () => {
		expect(labelExtrasFill(suggestion(), { snippets: [], advancedConfig: "" })).toEqual({
			snippets: ["authelia"],
			advancedConfig: "client_max_body_size 1g;",
		});
		expect(labelExtrasFill(suggestion(), { snippets: ["mine"], advancedConfig: "x 1;" })).toEqual({});
	});

	it("replaces or clears only what an earlier pick filled in", () => {
		const previous = { snippets: ["old"], advancedConfig: "old 1;" };
		expect(labelExtrasFill(suggestion(), { snippets: ["old"], advancedConfig: "old 1;" }, previous)).toEqual({
			snippets: ["authelia"],
			advancedConfig: "client_max_body_size 1g;",
		});
		expect(labelExtrasFill(undefined, { snippets: ["old"], advancedConfig: "old 1;" }, previous)).toEqual({
			snippets: [],
			advancedConfig: "",
		});
		// edited since: the user's now
		expect(labelExtrasFill(undefined, { snippets: ["old", "x"], advancedConfig: "old 2;" }, previous)).toEqual({});
	});

	it("never fills an advanced config the server didn't offer", () => {
		expect(
			labelAdvancedConfig(
				suggestion({
					advancedConfigStatus: "not_allowed",
					advancedConfigDirective: "location",
					advancedConfig: "x",
				}),
			),
		).toBe("");
		expect(labelExtrasFill(suggestion({ advancedConfigStatus: "disabled", advancedConfig: null }), {})).toEqual({
			snippets: ["authelia"],
		});
	});
});

describe("labelPrefill", () => {
	const form = { isNew: true, touched: new Set<string>(), snippets: [], advancedConfig: "" };
	it("fills snippets and config for admins on a new host only", () => {
		expect(labelPrefill(suggestion(), { ...form, isAdmin: true })).toMatchObject({ snippets: ["authelia"] });
		expect(labelPrefill(suggestion(), { ...form, isAdmin: false }).snippets).toBeUndefined();
		expect(labelPrefill(suggestion(), { ...form, isNew: false, isAdmin: true }).snippets).toBeUndefined();
	});

	it("leaves a location container's snippets to its location", () => {
		const result = labelPrefill(suggestion({ locationPath: "/api/" }), { ...form, isAdmin: true });
		expect(result.snippets).toBeUndefined();
		expect(result.advancedConfig).toBeUndefined();
	});
});

describe("locations from npm.path containers", () => {
	it("carry the label's snippets and config", () => {
		expect(locationFromCandidate(candidate())).toMatchObject({
			path: "/api/",
			snippets: ["authelia"],
			advancedConfig: "client_max_body_size 1g;",
		});
		const plain = locationFromCandidate(
			candidate({ snippets: [], advancedConfig: null, advancedConfigStatus: null }),
		);
		expect(plain).not.toHaveProperty("snippets");
		expect(plain.advancedConfig).toBe("");
	});

	it("fill a location card only from an npm.path container, into free fields", () => {
		expect(locationLabelFill(candidate(), { snippets: [], advancedConfig: "" }).changes).toEqual({
			snippets: ["authelia"],
			advancedConfig: "client_max_body_size 1g;",
		});
		expect(locationLabelFill(candidate({ locationPath: null }), { snippets: [] }).changes).toEqual({});
		expect(locationLabelFill(candidate(), { snippets: ["mine"], advancedConfig: "x;" }).changes).toEqual({});
	});
});
