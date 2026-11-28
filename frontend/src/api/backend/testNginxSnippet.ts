import * as api from "./base";
import type { NginxSnippetPayload } from "./createNginxSnippet";
import type { NginxSnippetTestResult } from "./models";

/** Checks a snippet the way a save would (with the hosts that use it when `id` is given), nothing is saved */
export async function testNginxSnippet(item: NginxSnippetPayload & { id?: number }): Promise<NginxSnippetTestResult> {
	return await api.post({
		url: "/nginx/snippets/test",
		data: item,
	});
}
