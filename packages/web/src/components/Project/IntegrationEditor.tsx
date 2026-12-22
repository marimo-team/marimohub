import { inspectSkill } from '@/components/Skills/frontmatter';
import { draftWarnings } from '@marimo-hub/core/chat/skill-draft';
import { asRecord } from '@marimo-hub/core/validation';
import { INTEGRATION_NAME_RE, blocksIntegrationEditor } from './integrationEditorUtils';
import { useIntegrationDirty } from './IntegrationEditorGuard';
import { FormErrorSummary } from '@/components/form/schema-form/FormErrorSummary';
import { validateCodeFields } from '@/components/form/schema-form/codeValidation';
import { lazy, Suspense, useId, useMemo, useRef, useState } from 'react';
import {
	AMBIENT_ENV_CONFLICT_HELP,
	INTEGRATION_TEST_HELP,
} from '@marimo-hub/core/integration-validation';
import { toast } from 'sonner';
import { FlaskConical } from 'lucide-react';
import { Button, Skeleton, TextField } from '@/components/ui';
import {
	useCreateIntegration,
	useIntegrationDetailQuery,
	useSkillOwners,
	useQueryReadinessQuery,
	useTestIntegration,
	useUpdateIntegration,
} from '@/api/hooks';
import type { IntegrationsScope } from '@/api/hooks';
import { isSkillList, compareSkills, MAX_SKILLS, newSkill, nextSkillName } from '@/lib/agentSkills';
import type { SavedSkills, Skill } from '@/lib/agentSkills';
import { skillErrors } from '@/components/Skills/skillValidation';
import type { HistoryContext } from '@/components/Skills/SkillHistoryDialog';
import { ApiRequestError } from '@/api/client';
import { SqlReadinessChecklist } from './SqlReadinessChecklist';
import { useDebouncedValue } from '@/hooks/useDebouncedValue';
import type { IntegrationEntry, IntegrationKind } from '@/types';
import {
	SchemaForm,
	buildDefaults,
	pruneForSubmit,
	redactSecretsForRequest,
	validateValue,
} from '@/components/form/schema-form';
import type { JsonSchemaNode, UiHints } from '@/components/form/schema-form';

export const SkillsEditor = lazy(() => import('@/components/Skills/SkillsEditor'));

function exportsAmbientEnv(schema: JsonSchemaNode, config: Record<string, unknown>): boolean {
	const property = schema.properties?.ambient_env;
	return property !== undefined && (config.ambient_env ?? property.default) === true;
}

export type SkillAction =
	| { action: 'manage' | 'import' }
	| { action: 'new'; draft?: { skill: Skill; omitted: string[]; similar: string[] } }
	| { action: 'edit'; integrationId: string; skillName: string; revision: string };

interface EditorProps {
	scope: IntegrationsScope;
	onDone: (result?: SavedSkills) => void;
	skillMode?: SkillAction & {
		deploymentNames: string[];
		saving: boolean;
		setSaving: (saving: boolean) => void;
		checkAccess: () => Promise<boolean>;
		onCancel: () => void;
	};
}

export function IntegrationEditor({
	scope,
	kind,
	entry,
	onDone,
	skillMode,
}: EditorProps & {
	kind: IntegrationKind | undefined;
	entry?: IntegrationEntry;
}) {
	const editing = entry !== undefined;
	const detailQuery = useIntegrationDetailQuery(scope, entry?.id);
	const [opened, setOpened] = useState<typeof detailQuery.data>();
	if (opened && blocksIntegrationEditor(detailQuery)) {
		setOpened(undefined);
	} else if (!opened && detailQuery.isFetchedAfterMount && detailQuery.isSuccess) {
		setOpened(detailQuery.data);
	}
	const detail = opened?.detail;
	if (!kind) {
		// A stored custom kind may be unavailable after a deployment change.
		return <p className="text-muted-foreground">This integration&apos;s kind is not available.</p>;
	}
	if (editing && detailQuery.isError && !opened) {
		return <p className="text-destructive">Could not load this integration. Go back and retry.</p>;
	}
	if (editing && detail === undefined) return <Skeleton className="h-40" />;
	if (
		skillMode &&
		detail &&
		(detail.kind !== 'agent_context' ||
			detail.scope !== 'project' ||
			!detail.enabled ||
			!isSkillList(detail.config.skills ?? []))
	) {
		return <p role="alert">This integration is no longer available for editing.</p>;
	}
	if (skillMode?.action === 'edit' && String(detail?.current_version) !== skillMode.revision)
		return <p role="alert">This skill changed. Reopen Skills to review the latest version.</p>;
	if (
		skillMode?.action === 'new' &&
		detail &&
		isSkillList(detail.config.skills) &&
		detail.config.skills.length >= MAX_SKILLS
	)
		return (
			<p role="alert">
				This integration already has {MAX_SKILLS} skills. Choose another integration or create a new
				one.
			</p>
		);
	return (
		<EditorForm
			skillMode={skillMode}
			key={detail?.id ?? kind.kind}
			scope={scope}
			kind={kind}
			initialName={detail?.name ?? ''}
			initialConfig={detail?.config ?? asRecord(buildDefaults(kind.json_schema)) ?? {}}
			entryId={detail?.id}
			version={detail?.current_version}
			etag={opened?.etag ?? (detail && JSON.stringify(detail.updated_at))}
			onDone={onDone}
		/>
	);
}

function saveErrorMessage(conflict: boolean, accessError: boolean, skillError: Error | null) {
	if (conflict)
		return 'This integration changed while you were editing. Copy your unsaved changes, then reopen the integration to review the latest version.';
	if (accessError)
		return 'Could not confirm permission to manage project skills. Your changes have not been saved.';
	if (!skillError) return;
	return skillError instanceof ApiRequestError && skillError.status === 422
		? skillError.message
		: 'Could not save project skills. Check the integration and try again.';
}

function EditorForm({
	scope,
	kind,
	initialName,
	initialConfig,
	entryId,
	version,
	etag,
	onDone,
	skillMode,
}: EditorProps & {
	kind: IntegrationKind;
	initialName: string;
	initialConfig: Record<string, unknown>;
	entryId?: string;
	version?: number;
	etag?: string;
}) {
	const editing = entryId !== undefined;
	const schema = kind.json_schema as JsonSchemaNode;
	const isAgentContext = kind.kind === 'agent_context';
	const hints: UiHints = { ...kind.ui_hints };
	if (isAgentContext) {
		for (const key of ['opencode_json', 'claude_settings_json']) {
			hints[key] = { ...hints[key], advanced: true, group: 'Advanced settings' };
		}
	}
	const [name, setName] = useState(initialName);
	const draft = skillMode?.action === 'new' ? skillMode.draft : undefined;
	const [reviewed, setReviewed] = useState(false);
	const original = initialConfig.skills ?? [];
	const savedSkills = isSkillList(original) ? original : undefined;
	const [config, setConfig] = useState(() => {
		if (skillMode?.action !== 'new' || !savedSkills) return initialConfig;
		return {
			...initialConfig,
			skills: [...savedSkills, draft?.skill ?? newSkill(nextSkillName(savedSkills))],
		};
	});
	const [accessError, setAccessError] = useState(false);
	const skillList = config.skills ?? [];
	const skills =
		isAgentContext && schema.properties?.skills && isSkillList(skillList) ? skillList : undefined;
	const owners = useSkillOwners(scope, entryId, name.trim(), !!skills, skillMode);
	const hasSkills = (skills?.length ?? 0) > 0;
	const checking =
		hasSkills && (owners.isFetching || !owners.isFetchedAfterMount || owners.isError);
	const ownership = owners.isFetchedAfterMount && owners.isSuccess ? owners.data : undefined;
	const taken = ownership?.taken;
	const [localSaving, setLocalSaving] = useState(false);
	const isPending = skillMode?.saving ?? localSaving;
	const setSaving = skillMode?.setSaving ?? setLocalSaving;
	const [validationMode, setValidationMode] = useState<'save' | 'test' | null>(null);
	const form = useRef<HTMLFormElement>(null);
	const openSkill = useRef<(index: number) => void>(null);
	const [baseline] = useState(() => JSON.stringify({ name: initialName, config: initialConfig }));
	const dirty = JSON.stringify({ name, config }) !== baseline;
	useIntegrationDirty(dirty);
	const mutationOptions = skillMode ? { suppressErrorToast: true } : undefined;
	const createIntegration = useCreateIntegration(scope, mutationOptions);
	const updateIntegration = useUpdateIntegration(scope, mutationOptions);
	const saveError = updateIntegration.error ?? createIntegration.error;
	const conflict = saveError instanceof ApiRequestError && saveError.status === 412;
	const message = saveErrorMessage(conflict, accessError, skillMode ? saveError : null);
	const candidate = draft && skills?.at(-1);
	const instructions = candidate && inspectSkill(candidate);
	const warnings = candidate ? draftWarnings(`${candidate.name}\n${candidate.content}`) : [];
	const hasCredentials = warnings.includes('possible credentials');
	const saveDisabled =
		(draft &&
			(!reviewed || !instructions?.body.trim() || !!instructions.warning || hasCredentials)) ||
		conflict ||
		checking ||
		(!!skillMode && (!dirty || (!editing && !hasSkills)));
	const checkAccess = async () => {
		if (!skillMode) return;
		const allowed = await skillMode.checkAccess();
		setAccessError(!allowed);
		if (!allowed) throw new Error('Could not verify project management access');
	};
	const validateDraft = (requireName: boolean, peers?: typeof ownership) => {
		const nextErrors = {
			...validateValue(
				schema,
				skills ? { ...config, skills: undefined } : config,
				'',
				true,
				kind.secret_sources,
			),
			...validateCodeFields(schema, config, hints),
			...(skills && skillErrors(skills, peers?.taken)),
		};
		if (requireName && !INTEGRATION_NAME_RE.test(name.trim())) {
			nextErrors.__name = 'Lowercase letters, digits, and hyphens; starting with a letter.';
		}
		if (requireName && peers?.shadowsInherited)
			nextErrors.__name = 'Choose a different name to keep the inherited integration active.';
		return nextErrors;
	};
	const errors = validationMode ? validateDraft(validationMode === 'save', ownership) : {};

	const prepareConfig = ({ requireName = false } = {}) => {
		setValidationMode(requireName ? 'save' : 'test');
		if (Object.keys(validateDraft(requireName)).length > 0) return;
		if (skillMode && editing) return { ...initialConfig, skills };
		return asRecord(pruneForSubmit(schema, config));
	};

	const checkOwners = async () => {
		await checkAccess();
		const fresh = await owners.refetch({ throwOnError: true });
		if (!fresh.isSuccess) throw new Error('Could not check skill names');
		return fresh.data;
	};

	const finishSave: HistoryContext['onDone'] = (saved, next) => {
		if (!skillMode) return onDone();
		onDone({
			integrationId: saved.id,
			revision: String(saved.current_version),
			baseline: version === undefined ? undefined : String(version),
			...compareSkills(savedSkills ?? [], next),
		});
	};

	const submit = async () => {
		const body = prepareConfig({ requireName: true });
		if (!body) return;
		if (draft) {
			if (!candidate || !savedSkills || skills?.length !== savedSkills.length + 1) return;
			body.skills = [...savedSkills, candidate];
		}
		try {
			if (skills && hasSkills) {
				const peers = await checkOwners();
				if (peers.shadowsInherited || skills.some((skill) => peers.taken.has(skill.name))) return;
			} else {
				await checkAccess();
			}
			const saved =
				entryId !== undefined
					? await updateIntegration.mutateAsync({
							id: entryId,
							etag,
							name: name.trim(),
							config: body,
						})
					: await createIntegration.mutateAsync({
							kind: kind.kind,
							name: name.trim(),
							config: body,
						});
			toast.success(editing ? 'Integration updated' : 'Integration added');
			finishSave(saved, skills ?? []);
		} catch (error) {
			if (
				skillMode &&
				error instanceof ApiRequestError &&
				(error.status === 403 || error.status === 401)
			)
				setAccessError(true);
		}
	};

	const save = () => {
		if (isPending || saveDisabled) return;
		setSaving(true);
		void submit().finally(() => setSaving(false));
	};

	let initialIndex;
	if (savedSkills) {
		if (skillMode?.action === 'new') initialIndex = savedSkills.length;
		if (skillMode?.action === 'edit')
			initialIndex = savedSkills.findIndex((skill) => skill.name === skillMode.skillName);
	}
	if (skillMode && (!skills || initialIndex === -1))
		return <p role="alert">This skill is no longer available. Reopen Skills to refresh.</p>;
	const skillEditor = skills && (
		<Suspense key="skills" fallback={<Skeleton className="h-24" />}>
			<SkillsEditor
				skills={skills}
				createOnly={!!draft}
				initialImport={skillMode?.action === 'import'}
				initialIndex={initialIndex}
				taken={taken}
				ref={openSkill}
				history={
					entryId && version && etag && savedSkills
						? {
								scope,
								id: entryId,
								version,
								etag,
								config: initialConfig,
								skills: savedSkills,
								dirty,
								onDone: finishSave,
								checkOwners: async () => (await checkOwners()).taken,
							}
						: undefined
				}
				onChange={(next) => {
					setReviewed(false);
					setConfig({ ...config, skills: next });
				}}
			/>
		</Suspense>
	);
	return (
		<form
			ref={form}
			inert={isAgentContext && isPending}
			className="flex flex-col gap-4"
			onSubmit={(e) => {
				e.preventDefault();
				if (!draft) save();
			}}
		>
			<FormErrorSummary
				errors={errors}
				form={form}
				revealField={(path) => {
					const match = /^skills\[(\d+)\]/.exec(path);
					if (match) openSkill.current?.(Number(match[1]));
				}}
			/>
			{(!skillMode || !editing) && (
				<div data-schema-field="__name">
					<TextField
						label={skillMode ? 'Integration name' : 'Name'}
						placeholder={skillMode ? 'project-skills' : 'prod'}
						value={name}
						onChange={(value) => {
							setName(value);
							setReviewed(false);
						}}
						error={errors.__name}
					/>
				</div>
			)}
			{skillMode ? (
				skillEditor
			) : (
				<IntegrationFields
					scope={scope}
					kind={kind}
					initialOptIn={initialConfig.allow_skill_updates_from_chat}
					skillEditor={skillEditor}
					config={config}
					setConfig={setConfig}
					hints={hints}
					errors={errors}
					editing={editing}
				/>
			)}
			{checking &&
				(owners.isError ? (
					<div role="alert" className="flex items-center gap-2 text-sm text-destructive">
						Could not check for conflicting skill names.
						<Button type="button" size="sm" onPress={() => void owners.refetch()}>
							Retry
						</Button>
					</div>
				) : (
					<output className="text-sm text-muted-foreground">Checking skill names…</output>
				))}
			{message && (
				<p role="alert" className="text-sm text-destructive">
					{message}
				</p>
			)}
			{draft && (
				<SkillDraftReview
					omitted={draft.omitted}
					hasBody={!!instructions?.body.trim()}
					warnings={warnings}
					reviewed={reviewed}
					onReview={setReviewed}
				/>
			)}
			<IntegrationActions
				onCancel={skillMode?.onCancel}
				scope={scope}
				kind={kind}
				entryId={entryId}
				prepareConfig={prepareConfig}
				saveDraft={draft ? save : undefined}
				isPending={isPending}
				saveDisabled={saveDisabled}
			/>
		</form>
	);
}

function IntegrationActions({
	onCancel,
	scope,
	kind,
	entryId,
	prepareConfig,
	saveDraft,
	isPending,
	saveDisabled,
}: {
	onCancel?: () => void;
	scope: IntegrationsScope;
	kind: IntegrationKind;
	entryId?: string;
	prepareConfig: () => Record<string, unknown> | undefined;
	saveDraft?: () => void;
	isPending: boolean;
	saveDisabled: boolean;
}) {
	return (
		<div className="flex justify-end gap-2 border-t pt-4">
			{onCancel && (
				<Button type="button" onPress={onCancel}>
					Cancel
				</Button>
			)}
			{kind.supports_test && (
				<TestConnectionButton
					scope={scope}
					kind={kind.kind}
					entryId={entryId}
					prepareConfig={prepareConfig}
				/>
			)}
			<Button
				type={saveDraft ? 'button' : 'submit'}
				onPress={saveDraft}
				variant="primary"
				isPending={isPending}
				isDisabled={saveDisabled}
			>
				{isPending
					? 'Saving…'
					: onCancel
						? 'Save skills'
						: entryId !== undefined
							? 'Save changes'
							: 'Add integration'}
			</Button>
		</div>
	);
}

function IntegrationFields({
	scope,
	kind,
	initialOptIn,
	skillEditor,
	config,
	setConfig,
	hints,
	errors,
	editing,
}: {
	scope: IntegrationsScope;
	kind: IntegrationKind;
	initialOptIn: unknown;
	skillEditor: React.ReactNode;
	config: Record<string, unknown>;
	setConfig: (value: Record<string, unknown>) => void;
	hints: UiHints;
	errors: Record<string, string>;
	editing: boolean;
}) {
	const schema = kind.json_schema as JsonSchemaNode;
	return (
		<>
			{kind.kind === 'iceberg_rest' && (
				<IcebergReadiness scope={scope} schema={schema} config={config} />
			)}
			<SchemaForm
				schema={schema}
				hints={hints}
				value={config}
				onChange={setConfig}
				errors={errors}
				editing={editing}
				secretSources={kind.secret_sources}
				customFields={
					kind.kind === 'agent_context'
						? {
								allow_skill_updates_from_chat: scope !== 'org' && (
									<SkillUpdateOptIn
										key="allow_skill_updates_from_chat"
										checked={config.allow_skill_updates_from_chat === true}
										onChange={(checked) =>
											setConfig({
												...config,
												allow_skill_updates_from_chat:
													checked === Boolean(initialOptIn) ? initialOptIn : checked,
											})
										}
									/>
								),
								skills: skillEditor,
							}
						: undefined
				}
			/>
			{exportsAmbientEnv(schema, config) && (
				<p className="text-sm text-muted-foreground">
					If other connections export the same variables: {AMBIENT_ENV_CONFLICT_HELP}{' '}
					{INTEGRATION_TEST_HELP}
				</p>
			)}
		</>
	);
}

function SkillDraftReview({
	omitted,
	hasBody,
	warnings,
	reviewed,
	onReview,
}: {
	omitted: string[];
	hasBody: boolean;
	warnings: string[];
	reviewed: boolean;
	onReview: (value: boolean) => void;
}) {
	const reviewId = useId();
	return (
		<div className="space-y-2 text-sm">
			{!hasBody && (
				<p role="alert" className="text-destructive">
					Add reusable steps to the Markdown body before saving.
				</p>
			)}
			{omitted.length > 0 && (
				<p className="text-amber-700 dark:text-amber-400">
					Omitted from the draft: {omitted.join(', ')}. Check for missing steps.
				</p>
			)}
			{warnings.length > 0 && (
				<p role="alert" className="text-amber-700 dark:text-amber-400">
					Check for {warnings.join(', ')}.
					{warnings.includes('possible credentials') && ' Remove credentials to enable saving.'}
				</p>
			)}
			<label className="flex items-start gap-2">
				<input
					className="mt-1"
					aria-labelledby={reviewId}
					type="checkbox"
					checked={reviewed}
					onChange={(event) => onReview(event.target.checked)}
				/>
				<span id={reviewId}>I reviewed the instructions and removed private details.</span>
			</label>
		</div>
	);
}

function IcebergReadiness({
	scope,
	schema,
	config,
}: {
	scope: IntegrationsScope;
	schema: JsonSchemaNode;
	config: Record<string, unknown>;
}) {
	const readinessConfig = useMemo(
		() => asRecord(redactSecretsForRequest(schema, pruneForSubmit(schema, config), config)) ?? {},
		[schema, config],
	);
	const debouncedReadinessConfig = useDebouncedValue(readinessConfig);
	const readinessQuery = useQueryReadinessQuery(scope, {
		kind: 'iceberg_rest',
		config: debouncedReadinessConfig,
	});
	return (
		<SqlReadinessChecklist
			checks={readinessQuery.data}
			isPending={readinessQuery.isPending || readinessConfig !== debouncedReadinessConfig}
			isError={readinessQuery.isError}
		/>
	);
}

function SkillUpdateOptIn({
	checked,
	onChange,
}: {
	checked: boolean;
	onChange: (checked: boolean) => void;
}) {
	const optInId = useId();
	return (
		<div className="flex flex-col gap-1">
			<label className="flex cursor-pointer items-center gap-2 text-sm font-medium">
				<input
					type="checkbox"
					className="size-4 accent-primary"
					aria-labelledby={optInId}
					aria-describedby={`${optInId}-hint`}
					checked={checked}
					onChange={(event) => onChange(event.target.checked)}
				/>
				<span id={optInId}>Allow skill updates from chat</span>
			</label>
			<p id={`${optInId}-hint`} className="pl-6 text-xs text-muted-foreground">
				Each assistant proposal requires review. You can edit skills manually with this setting off.
			</p>
		</div>
	);
}

function TestConnectionButton({
	scope,
	kind,
	entryId,
	prepareConfig,
}: {
	scope: IntegrationsScope;
	kind: string;
	entryId?: string;
	prepareConfig: () => Record<string, unknown> | undefined;
}) {
	const testIntegration = useTestIntegration(scope);
	const handleTest = async () => {
		const body = prepareConfig();
		if (!body) return;
		try {
			const result = await testIntegration.mutateAsync({
				source: 'draft',
				kind,
				config: body,
				...(entryId ? { id: entryId } : {}),
			});
			if (result.ok) {
				toast.success(
					`Connection OK${result.latency_ms !== undefined ? ` (${result.latency_ms} ms)` : ''}${
						result.details ? ` — ${result.details}` : ''
					}`,
				);
			} else {
				toast.error(`Connection failed${result.details ? ` — ${result.details}` : ''}`);
			}
		} catch {
			return;
		}
	};

	return (
		<Button
			type="button"
			variant="ghost"
			isDisabled={testIntegration.isPending}
			onPress={() => void handleTest()}
		>
			<FlaskConical className="size-4" aria-hidden />
			{testIntegration.isPending ? 'Testing…' : 'Test connection'}
		</Button>
	);
}
