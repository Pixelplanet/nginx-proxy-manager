import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	createNginxSnippet,
	getNginxSnippet,
	type NginxSnippet,
	type NginxSnippetPayload,
	updateNginxSnippet,
} from "src/api/backend";

const emptySnippet = (): NginxSnippet => ({
	id: 0,
	createdOn: "",
	modifiedOn: "",
	ownerUserId: 0,
	name: "",
	description: "",
	serverConfig: "",
	locationConfig: "",
	meta: {},
	usedBy: 0,
	hosts: [],
});

const useNginxSnippet = (id: number | "new", options = {}) => {
	return useQuery<NginxSnippet, Error>({
		queryKey: ["nginx-snippet", id],
		queryFn: () => (id === "new" ? Promise.resolve(emptySnippet()) : getNginxSnippet(id)),
		staleTime: 60 * 1000,
		...options,
	});
};

const useSetNginxSnippet = () => {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: ({ id, ...values }: NginxSnippetPayload & { id?: number }) =>
			id ? updateNginxSnippet(id, values) : createNginxSnippet(values),
		onSuccess: async ({ id }: NginxSnippet) => {
			queryClient.invalidateQueries({ queryKey: ["nginx-snippet", id] });
			queryClient.invalidateQueries({ queryKey: ["nginx-snippets"] });
			queryClient.invalidateQueries({ queryKey: ["audit-logs"] });
			// the hosts that use it were regenerated
			queryClient.invalidateQueries({ queryKey: ["proxy-hosts"] });
		},
	});
};

export { useNginxSnippet, useSetNginxSnippet };
