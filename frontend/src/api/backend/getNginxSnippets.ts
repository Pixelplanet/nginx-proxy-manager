import * as api from "./base";
import type { NginxSnippet } from "./models";

export async function getNginxSnippets(params = {}): Promise<NginxSnippet[]> {
	return await api.get({
		url: "/nginx/snippets",
		params,
	});
}
