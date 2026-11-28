import * as api from "./base";
import type { NginxSnippetPayload } from "./createNginxSnippet";
import type { NginxSnippet } from "./models";

export async function updateNginxSnippet(id: number, item: Partial<NginxSnippetPayload>): Promise<NginxSnippet> {
	return await api.put({
		url: `/nginx/snippets/${id}`,
		data: item,
	});
}
