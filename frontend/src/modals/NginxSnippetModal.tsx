import { IconPlayerPlay } from "@tabler/icons-react";
import EasyModal, { type InnerModalProps } from "ez-modal-react";
import { Field, Form } from "formik";
import { type ReactNode, useState } from "react";
import { Alert } from "react-bootstrap";
import Modal from "react-bootstrap/Modal";
import { isApiError, type NginxSnippetPayload, type NginxSnippetTestResult, testNginxSnippet } from "src/api/backend";
import { Button, Loading, NginxConfigField, NginxErrorMessage } from "src/components";
import { FormModal } from "src/components/Form";
import { useNginxSnippet, useSetNginxSnippet } from "src/hooks";
import { intl, T } from "src/locale";
import { formatApiError, getNginxErrorDetails } from "src/modules/HostStatus";
import { showObjectSuccess } from "src/notifications";

const NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** The name rule of the API, for the field */
export const validateSnippetName = (value: string): string | undefined => {
	if (!`${value ?? ""}`.trim()) return intl.formatMessage({ id: "error.required" });
	if (!NAME_PATTERN.test(value)) return intl.formatMessage({ id: "snippets.invalid-name" });
	return undefined;
};

const showNginxSnippetModal = (id: number | "new") => {
	EasyModal.show(NginxSnippetModal, { id });
};

// Why a part can't be saved (details.code of a snippet_part error), see checkSnippetPart() in the backend
const PART_ERROR_KEYS: Record<string, string> = {
	too_long: "snippets.part.too-long",
	unbalanced_braces: "snippets.part.unbalanced-braces",
	forbidden_directive: "snippets.part.forbidden-directive",
	location_modifier: "snippets.part.location-modifier",
};

// codes whose details.detail (the directive or the location line, as the server read it) is shown below the text
const PART_ERROR_DETAIL = new Set(["forbidden_directive", "location_modifier"]);

/** "app.example.com, #4": the hosts of a 409 (snippet in use) or a snippet_unplaced error */
const hostNames = (hosts?: { id: number; domainNames?: string[] }[]) =>
	(hosts || []).map((h) => h.domainNames?.[0] || `#${h.id}`).join(", ");

/** An API error as the modal shows it: nginx's error worded from its details, or the message */
const errorContent = (err: unknown): ReactNode => {
	const details = getNginxErrorDetails(err);
	if (details) {
		return <NginxErrorMessage message={formatApiError(err)} details={details} />;
	}
	if (isApiError(err) && err.details?.kind === "snippet_in_use") {
		return intl.formatMessage({ id: "snippets.in-use-rename-hosts" }, { hosts: hostNames(err.details.hosts) });
	}
	if (isApiError(err) && err.details?.kind === "snippet_unplaced") {
		return intl.formatMessage({ id: "snippets.unplaced-hosts-list" }, { hosts: hostNames(err.details.hosts) });
	}
	if (isApiError(err) && err.details?.kind === "snippet_part") {
		const reasonKey = PART_ERROR_KEYS[err.details.code];
		if (reasonKey) {
			const text = intl.formatMessage(
				{ id: "snippets.part-error" },
				{ part: err.details.part, reason: intl.formatMessage({ id: reasonKey }) },
			);
			// a forbidden directive (which one and why, as the server says it) or the refused location line
			return PART_ERROR_DETAIL.has(err.details.code) && err.details.detail ? (
				<>
					{text}
					<div className="small text-break mt-1">{err.details.detail}</div>
				</>
			) : (
				text
			);
		}
	}
	return formatApiError(err);
};

interface Props extends InnerModalProps {
	id: number | "new";
}
const NginxSnippetModal = EasyModal.create(({ id, visible, remove }: Props) => {
	const { data, isLoading, error } = useNginxSnippet(id);
	const { mutate: setSnippet } = useSetNginxSnippet();
	const [errorMsg, setErrorMsg] = useState<ReactNode | null>(null);
	const [isSubmitting, setIsSubmitting] = useState(false);
	const [isTesting, setIsTesting] = useState(false);
	const [testResult, setTestResult] = useState<NginxSnippetTestResult | null>(null);

	const payloadOf = (values: any): NginxSnippetPayload => ({
		name: `${values.name ?? ""}`.trim(),
		description: values.description || "",
		serverConfig: values.serverConfig || "",
		locationConfig: values.locationConfig || "",
	});

	const onTest = async (form: any) => {
		const errors = await form.validateForm();
		if (Object.keys(errors).length) {
			form.setTouched({ name: true });
			return;
		}
		setIsTesting(true);
		setErrorMsg(null);
		setTestResult(null);
		try {
			setTestResult(await testNginxSnippet({ ...payloadOf(form.values), ...(data?.id ? { id: data.id } : {}) }));
		} catch (err) {
			setErrorMsg(errorContent(err));
		}
		setIsTesting(false);
	};

	const onSubmit = async (values: any, { setSubmitting }: any) => {
		if (isSubmitting) return;
		setIsSubmitting(true);
		setErrorMsg(null);
		setTestResult(null);
		setSnippet(
			{ ...payloadOf(values), ...(data?.id ? { id: data.id } : {}) },
			{
				onError: (err: unknown) => setErrorMsg(errorContent(err)),
				onSuccess: () => {
					showObjectSuccess("snippet", "saved");
					remove();
				},
				onSettled: () => {
					setIsSubmitting(false);
					setSubmitting(false);
				},
			},
		);
	};

	return (
		<>
			{(isLoading || (error && !data)) && (
				<Modal show={visible} onHide={remove} size="lg">
					{!isLoading && error && (
						<Alert variant="danger" className="m-3">
							{error?.message || "Unknown error"}
						</Alert>
					)}
					{isLoading && <Loading noLogo />}
				</Modal>
			)}
			{!isLoading && data && (
				<FormModal
					size="lg"
					show={visible}
					onHide={remove}
					preventHide={isSubmitting}
					initialValues={{
						name: data.name || "",
						description: data.description || "",
						serverConfig: data.serverConfig || "",
						locationConfig: data.locationConfig || "",
					}}
					onSubmit={onSubmit}
				>
					{({ onHide, ...form }: any) => (
						<Form>
							<Modal.Header closeButton>
								<Modal.Title>
									<T id={data.id ? "object.edit" : "object.add"} tData={{ object: "snippet" }} />
								</Modal.Title>
							</Modal.Header>
							<Modal.Body>
								<Alert variant="danger" show={!!errorMsg} onClose={() => setErrorMsg(null)} dismissible>
									{errorMsg}
								</Alert>
								{testResult ? (
									<Alert
										variant={testResult.ok ? "success" : "danger"}
										onClose={() => setTestResult(null)}
										dismissible
										data-testid="snippet-test-result"
									>
										{testResult.ok ? (
											<T id="snippets.test-ok" data={{ count: testResult.hosts.length }} />
										) : testResult.nginxDetails ? (
											<NginxErrorMessage
												message={testResult.nginxErr || ""}
												details={testResult.nginxDetails}
											/>
										) : (
											testResult.nginxErr
										)}
									</Alert>
								) : null}
								<div className="row">
									<div className="col-md-5">
										<Field name="name" validate={validateSnippetName}>
											{({ field, form }: any) => (
												<div className="mb-3">
													<label className="form-label required" htmlFor="snippet-name">
														<T id="column.name" />
													</label>
													<input
														id="snippet-name"
														type="text"
														className={`form-control ${form.errors.name && form.touched.name ? "is-invalid" : ""}`}
														autoComplete="off"
														placeholder="authelia"
														maxLength={64}
														{...field}
													/>
													{form.errors.name && form.touched.name ? (
														<div className="invalid-feedback">{form.errors.name}</div>
													) : (
														<small className="form-hint">
															<T id="snippets.name-hint" />
														</small>
													)}
												</div>
											)}
										</Field>
									</div>
									<div className="col-md-7">
										<Field name="description">
											{({ field }: any) => (
												<div className="mb-3">
													<label className="form-label" htmlFor="snippet-description">
														<T id="snippets.description" />
													</label>
													<input
														id="snippet-description"
														type="text"
														className="form-control"
														autoComplete="off"
														maxLength={255}
														{...field}
													/>
												</div>
											)}
										</Field>
									</div>
								</div>
								{data.usedBy > 0 ? (
									<div className="small text-secondary mb-2" data-testid="snippet-modal-used-by">
										<T id="snippets.used-by" data={{ count: data.usedBy }} />
									</div>
								) : null}
								<NginxConfigField
									name="serverConfig"
									id="snippet-server-config"
									label="snippets.server-config"
								/>
								<small className="form-hint">
									<T id="snippets.server-config.hint" />
								</small>
								<NginxConfigField
									name="locationConfig"
									id="snippet-location-config"
									label="snippets.location-config"
								/>
								<small className="form-hint">
									<T id="snippets.location-config.hint" />
								</small>
							</Modal.Body>
							<Modal.Footer>
								<Button data-bs-dismiss="modal" onClick={onHide} disabled={isSubmitting}>
									<T id="cancel" />
								</Button>
								<Button
									className="ms-auto me-2"
									onClick={() => onTest(form)}
									isLoading={isTesting}
									disabled={isSubmitting || isTesting}
								>
									<IconPlayerPlay size={16} className="me-1" />
									<T id="test" />
								</Button>
								<Button
									type="submit"
									actionType="primary"
									className="btn-azure"
									data-bs-dismiss="modal"
									isLoading={isSubmitting}
									disabled={isSubmitting}
								>
									<T id="save" />
								</Button>
							</Modal.Footer>
						</Form>
					)}
				</FormModal>
			)}
		</>
	);
});

export { showNginxSnippetModal };
