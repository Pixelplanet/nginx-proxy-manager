import { Field } from "formik";
import Select, { type MultiValue } from "react-select";
import type { NginxSnippetStatus } from "src/api/backend";
import { useNginxSnippets } from "src/hooks";
import { intl, T } from "src/locale";
import { formatValueList } from "src/modules/UpstreamText";

interface SnippetOption {
	value: string;
	label: string;
	description: string;
}

interface SelectProps {
	id: string;
	value?: string[];
	onChange: (names: string[]) => void;
	disabled?: boolean;
	ariaLabel?: string;
}

/**
 * Multi-select of the nginx snippets (admins only: the list comes from the admin-only API). Selected names that
 * no snippet has (any more) stay visible, so saving doesn't drop them silently: what uses them is not served
 * (503) until the snippet exists again or the name is removed here.
 */
export function SnippetsSelect({ id, value, onChange, disabled, ariaLabel }: SelectProps) {
	const { data, isLoading } = useNginxSnippets();
	const options: SnippetOption[] = (Array.isArray(data) ? data : []).map((s) => ({
		value: s.name,
		label: s.name,
		description: s.description,
	}));
	const selected = (value || []).map(
		(name) => options.find((o) => o.value === name) || { value: name, label: name, description: "" },
	);
	return (
		<Select<SnippetOption, true>
			inputId={id}
			className="react-select-container"
			classNamePrefix="react-select"
			isMulti
			isClearable={false}
			isDisabled={disabled}
			isLoading={isLoading}
			aria-label={ariaLabel}
			placeholder={intl.formatMessage({ id: "snippets.placeholder" })}
			noOptionsMessage={() => intl.formatMessage({ id: "snippets.no-options" })}
			options={options}
			value={selected}
			formatOptionLabel={(o, meta) =>
				meta.context === "menu" ? (
					<span>
						<code>{o.label}</code>
						{o.description ? <span className="text-secondary small ms-2">{o.description}</span> : null}
					</span>
				) : (
					o.label
				)
			}
			onChange={(v: MultiValue<SnippetOption>) => onChange(v.map((o) => o.value))}
		/>
	);
}

/** The snippets of a host or location for users who can't change them */
export function SnippetsReadOnly({ names }: { names?: string[] }) {
	if (!names?.length) return null;
	return (
		<div className="small text-secondary mb-3" data-testid="snippets-readonly">
			<T id="snippets.readonly" data={{ names: formatValueList(names) }} />
		</div>
	);
}

// why a location would serve requests without the snippets that protect them, see NginxSnippetConflict
const SHADOWED_KEYS: Record<string, string> = {
	server_location: "snippets.shadowed.server-location",
	location: "snippets.shadowed.location",
	asset_cache: "snippets.shadowed.asset-cache",
	unprotected: "snippets.shadowed.unprotected",
	advanced_config: "snippets.shadowed.advanced-config",
	server_part: "snippets.shadowed.server-part",
	acme_challenge: "snippets.shadowed.acme-challenge",
};

/**
 * What the server reported about the host's snippets when it last rendered them. Nothing is served without its
 * snippets: the host's own missing (or unplaced) ones block the whole host (503), a missing one on a custom
 * location only that location. A refused one (its server part has a location without ^~ or =) blocks the host
 * wherever it is used. A location that would take requests away from what a snippet protects (shadowed) is left
 * out or replaced by a 503 stub, or the host is blocked.
 */
export function SnippetsStatus({ status }: { status?: NginxSnippetStatus | null }) {
	const refused = status?.refused || [];
	const blocked = (status?.blocked || []).filter((name) => !refused.includes(name));
	const unplaced = status?.unplaced || [];
	const elsewhere = (status?.missing || []).filter((name) => !blocked.includes(name));
	const shadowed = status?.shadowed || [];
	if (!blocked.length && !elsewhere.length && !unplaced.length && !refused.length && !shadowed.length) return null;
	return (
		<div className="small mb-3" data-testid="snippets-status">
			{shadowed.map((c) => (
				<div className="text-danger" data-testid="snippets-shadowed" key={`${c.reason} ${c.path} ${c.by}`}>
					<T
						id={SHADOWED_KEYS[c.reason] || "snippets.shadowed.location"}
						data={{ path: c.path, by: c.by }}
					/>
				</div>
			))}
			{refused.length ? (
				<div className="text-danger" data-testid="snippets-refused">
					<T id="snippets.refused" data={{ names: formatValueList(refused) }} />
				</div>
			) : null}
			{blocked.length ? (
				<div className="text-danger" data-testid="snippets-blocked">
					<T id="snippets.blocked" data={{ names: formatValueList(blocked) }} />
				</div>
			) : null}
			{unplaced.length ? (
				<div className="text-danger">
					<T id="snippets.unplaced" data={{ names: formatValueList(unplaced) }} />
				</div>
			) : null}
			{elsewhere.length ? (
				<div className="text-warning">
					<T id="snippets.missing" data={{ names: formatValueList(elsewhere) }} />
				</div>
			) : null}
		</div>
	);
}

interface FieldProps {
	name?: string;
	isAdmin: boolean;
	status?: NginxSnippetStatus | null;
}

/** The host's snippets: a select for admins, the names for everyone else */
export function SnippetsField({ name = "snippets", isAdmin, status }: FieldProps) {
	return (
		<Field name={name}>
			{({ field, form }: any) =>
				isAdmin ? (
					<div className="mb-3" data-testid="snippets-field">
						<label className="form-label" htmlFor="snippets">
							<T id="snippets" />
						</label>
						<SnippetsSelect
							id="snippets"
							value={field.value}
							onChange={(names) => form.setFieldValue(name, names)}
						/>
						<small className="form-hint">
							<T id="snippets.host-hint" />
						</small>
						<SnippetsStatus status={status} />
					</div>
				) : (
					<>
						<SnippetsReadOnly names={field.value} />
						<SnippetsStatus status={status} />
					</>
				)
			}
		</Field>
	);
}
