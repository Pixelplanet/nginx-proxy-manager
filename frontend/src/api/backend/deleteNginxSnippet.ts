import * as api from "./base";

export async function deleteNginxSnippet(id: number): Promise<boolean> {
	return await api.del({
		url: `/nginx/snippets/${id}`,
	});
}
