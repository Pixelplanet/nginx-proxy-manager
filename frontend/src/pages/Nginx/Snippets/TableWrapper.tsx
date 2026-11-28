import { IconHelp, IconSearch } from "@tabler/icons-react";
import { useState } from "react";
import Alert from "react-bootstrap/Alert";
import { deleteNginxSnippet, isApiError, type NginxSnippet } from "src/api/backend";
import { Button, LoadingPage } from "src/components";
import { useNginxSnippets } from "src/hooks";
import { intl, T } from "src/locale";
import { showDeleteConfirmModal, showHelpModal, showNginxSnippetModal } from "src/modals";
import { showObjectSuccess } from "src/notifications";
import Table from "./Table";

/** "app.example.com, #4": the hosts a 409 (snippet in use) names */
export const inUseHosts = (err: unknown): string | null => {
	if (!isApiError(err) || err.details?.kind !== "snippet_in_use") return null;
	const hosts: { id: number; domainNames?: string[] }[] = err.details.hosts || [];
	return hosts.map((h) => h.domainNames?.[0] || `#${h.id}`).join(", ");
};

export default function TableWrapper() {
	const [search, setSearch] = useState("");
	const { isFetching, isLoading, isError, error, data } = useNginxSnippets();

	if (isLoading) {
		return <LoadingPage />;
	}

	if (isError) {
		return <Alert variant="danger">{error?.message || "Unknown error"}</Alert>;
	}

	const handleDelete = async (id: number) => {
		try {
			await deleteNginxSnippet(id);
		} catch (err) {
			const hosts = inUseHosts(err);
			if (hosts !== null) {
				throw new Error(intl.formatMessage({ id: "snippets.in-use-hosts" }, { hosts }));
			}
			throw err;
		}
		showObjectSuccess("snippet", "deleted");
	};

	let filtered = null;
	if (search && data) {
		filtered = data?.filter(
			(item) => item.name.toLowerCase().includes(search) || item.description.toLowerCase().includes(search),
		);
	} else if (search !== "") {
		setSearch("");
	}

	return (
		<div className="card mt-4">
			<div className="card-status-top bg-azure" />
			<div className="card-table">
				<div className="card-header">
					<div className="row w-full">
						<div className="col">
							<h2 className="mt-1 mb-0">
								<T id="snippets" />
							</h2>
						</div>
						<div className="col-md-auto col-sm-12">
							<div className="ms-auto d-flex flex-wrap btn-list">
								{data?.length ? (
									<div className="input-group input-group-flat w-auto">
										<span className="input-group-text input-group-text-sm">
											<IconSearch size={16} />
										</span>
										<input
											id="advanced-table-search"
											type="text"
											className="form-control form-control-sm"
											autoComplete="off"
											onChange={(e: any) => setSearch(e.target.value.toLowerCase().trim())}
										/>
									</div>
								) : null}
								<Button size="sm" onClick={() => showHelpModal("Snippets", "azure")}>
									<IconHelp size={20} />
								</Button>
								{data?.length ? (
									<Button size="sm" className="btn-azure" onClick={() => showNginxSnippetModal("new")}>
										<T id="object.add" tData={{ object: "snippet" }} />
									</Button>
								) : null}
							</div>
						</div>
					</div>
				</div>
				<Table
					data={filtered ?? data ?? []}
					isFetching={isFetching}
					isFiltered={!!filtered}
					onEdit={(id: number) => showNginxSnippetModal(id)}
					onDelete={(snippet: NginxSnippet) =>
						showDeleteConfirmModal({
							title: <T id="object.delete" tData={{ object: "snippet" }} />,
							onConfirm: () => handleDelete(snippet.id),
							invalidations: [["nginx-snippets"], ["nginx-snippet", snippet.id]],
							children: (
								<>
									<T id="object.delete.content" tData={{ object: "snippet" }} />
									{snippet.usedBy > 0 ? (
										<div className="text-warning mt-2">
											<T id="snippets.delete-in-use" data={{ count: snippet.usedBy }} />
										</div>
									) : null}
								</>
							),
						})
					}
					onNew={() => showNginxSnippetModal("new")}
				/>
			</div>
		</div>
	);
}
