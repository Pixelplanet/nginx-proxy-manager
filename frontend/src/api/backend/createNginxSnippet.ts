import * as api from "./base";
import type { NginxSnippet } from "./models";

export type NginxSnippetPayload = Pick<NginxSnippet, "name" | "description" | "serverConfig" | "locationConfig">;

export async function createNginxSnippet(item: NginxSnippetPayload): Promise<NginxSnippet> {
	return await api.post({
		url: "/nginx/snippets",
		data: item,
	});
}
