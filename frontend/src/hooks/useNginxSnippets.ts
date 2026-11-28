import { useQuery } from "@tanstack/react-query";
import { getNginxSnippets, type NginxSnippet } from "src/api/backend";

/** All nginx snippets. Admin only: pass `enabled: false` for anyone else, the API refuses them */
const useNginxSnippets = (options = {}) => {
	return useQuery<NginxSnippet[], Error>({
		queryKey: ["nginx-snippets"],
		queryFn: () => getNginxSnippets(),
		staleTime: 60 * 1000,
		...options,
	});
};

export { useNginxSnippets };
