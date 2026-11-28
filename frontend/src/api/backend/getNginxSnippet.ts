import * as api from "./base";
import type { NginxSnippet } from "./models";

export async function getNginxSnippet(id: number): Promise<NginxSnippet> {
	return await api.get({
		url: `/nginx/snippets/${id}`,
	});
}
