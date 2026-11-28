import { IconDotsVertical, IconEdit, IconTrash } from "@tabler/icons-react";
import { createColumnHelper, useTable } from "@tanstack/react-table";
import { useMemo } from "react";
import type { NginxSnippet } from "src/api/backend";
import { EmptyData, ValueWithDateFormatter } from "src/components";
import { type Features, features } from "src/components/Table/features";
import { TableLayout } from "src/components/Table/TableLayout";
import { intl, T } from "src/locale";
import { ADMIN } from "src/modules/Permissions";

interface Props {
	data: NginxSnippet[];
	isFiltered?: boolean;
	isFetching?: boolean;
	onEdit?: (id: number) => void;
	onDelete?: (snippet: NginxSnippet) => void;
	onNew?: () => void;
}

/** The hosts that use a snippet, for the title of the "used by" cell */
const usedByTitle = (row: NginxSnippet) =>
	(row.hosts || [])
		.map((h) => `${(h.domainNames || []).join(", ") || `#${h.id}`}${h.locations?.length ? ` (${h.locations.join(", ")})` : ""}`)
		.join("\n");

export default function Table({ data, isFetching, isFiltered, onEdit, onDelete, onNew }: Props) {
	const columnHelper = createColumnHelper<Features, NginxSnippet>();
	const columns = useMemo(
		() => [
			columnHelper.accessor((row: any) => row, {
				id: "name",
				header: intl.formatMessage({ id: "column.name" }),
				cell: (info: any) => (
					<ValueWithDateFormatter value={info.getValue().name} createdOn={info.getValue().createdOn} />
				),
			}),
			columnHelper.accessor((row: any) => row.description, {
				id: "description",
				header: intl.formatMessage({ id: "snippets.description" }),
				cell: (info: any) => <span className="text-secondary text-break">{info.getValue()}</span>,
			}),
			columnHelper.accessor((row: any) => row, {
				id: "usedBy",
				header: intl.formatMessage({ id: "proxy-hosts" }),
				cell: (info: any) => (
					<span title={usedByTitle(info.getValue())} data-testid="snippet-used-by">
						<T id="proxy-hosts.count" data={{ count: info.getValue().usedBy }} />
					</span>
				),
			}),
			columnHelper.display({
				id: "id",
				cell: (info: any) => {
					return (
						<span className="dropdown">
							<button
								type="button"
								className="btn dropdown-toggle btn-action btn-sm px-1"
								data-bs-boundary="viewport"
								data-bs-toggle="dropdown"
							>
								<IconDotsVertical />
							</button>
							<div className="dropdown-menu dropdown-menu-end">
								<span className="dropdown-header">
									<T
										id="object.actions-title"
										tData={{ object: "snippet" }}
										data={{ id: info.row.original.id }}
									/>
								</span>
								<a
									className="dropdown-item"
									href="#"
									onClick={(e) => {
										e.preventDefault();
										onEdit?.(info.row.original.id);
									}}
								>
									<IconEdit size={16} />
									<T id="action.edit" />
								</a>
								<div className="dropdown-divider" />
								<a
									className="dropdown-item"
									href="#"
									onClick={(e) => {
										e.preventDefault();
										onDelete?.(info.row.original);
									}}
								>
									<IconTrash size={16} />
									<T id="action.delete" />
								</a>
							</div>
						</span>
					);
				},
				meta: {
					className: "text-end w-1",
				},
			}),
		],
		[columnHelper, onEdit, onDelete],
	);

	const tableInstance = useTable({
		features,
		columns,
		data,
		meta: {
			isFetching,
		},
		enableSortingRemoval: false,
	});

	return (
		<TableLayout
			tableInstance={tableInstance}
			emptyState={
				<EmptyData
					object="snippet"
					objects="snippets"
					tableInstance={tableInstance}
					onNew={onNew}
					isFiltered={isFiltered}
					color="azure"
					permissionSection={ADMIN}
				/>
			}
		/>
	);
}
