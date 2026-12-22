import { IntegrationHistory } from './IntegrationHistory';
import { OrgIntegrationImpact, useOrgImpact } from './OrgIntegrationImpact';
import { inspectSkill } from '@/components/Skills/frontmatter';
import { draftWarnings } from '@marimo-hub/core/chat/skill-draft';
import { asRecord } from '@marimo-hub/core/validation';
import {
	INTEGRATION_NAME_RE,
	blocksIntegrationEditor,
	integrationTiming,
} from './integrationEditorUtils';
import { useIntegrationDirty } from './IntegrationEditorGuard';
import { FormErrorSummary } from '@/components/form/schema-form/FormErrorSummary';
import { validateCodeFields } from '@/components/form/schema-form/codeValidation';
import { lazy, Suspense, useId, useMemo, useRef, useState } from 'react';
import {
	AMBIENT_ENV_CONFLICT_HELP,
	INTEGRATION_TEST_HELP,
} from '@marimo-hub/core/integration-validation';
import { flushSync } from 'react-dom';
import { toast } from 'sonner';
import { FlaskConical } from 'lucide-react';
import { Button, Skeleton, TextField } from '@/components/ui';
import {
	useCapabilitiesQuery,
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
import {
	supportsDataOperation,
	supportsObjectBrowse,
	supportsTableBrowse,
} from '@/lib/integrationBrowse';
import { skillErrors } from '@/components/Skills/skillValidation';
import type { HistoryContext } from '@/components/Skills/SkillHistoryDialog';
import { ApiRequestError } from '@/api/client';
import { SqlReadinessChecklist } from './SqlReadinessChecklist';
import { useDebouncedValue } from '@/hooks/useDebouncedValue';
import type { IntegrationEntry, IntegrationKind } from '@/types';
import {
	SchemaForm,
	SECRET_MARK,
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
	onSetupSave?: (name: string, config: Record<string, unknown>) => Promise<void>;
	onOpenData?: (iid: string) => void;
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
	onSetupSave,
	scope,
	kind,
	entry,
	onDone,
	onOpenData,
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
			onSetupSave={onSetupSave}
			skillMode={skillMode}
			key={detail?.id ?? kind.kind}
			scope={scope}
			kind={kind}
			initialName={detail?.name ?? ''}
			initialConfig={detail?.config ?? asRecord(buildDefaults(kind.json_schema)) ?? {}}
			entry={detail}
			etag={opened?.etag ?? (detail && JSON.stringify(detail.updated_at))}
			onDone={onDone}
			onOpenData={detail && !detail.enabled ? undefined : onOpenData}
			stale={
				!!opened &&
				!!detailQuery.data &&
				(opened.etag !== detailQuery.data.etag ||
					opened.detail.current_version !== detailQuery.data.detail.current_version)
			}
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

function setupHints(kind: IntegrationKind, schema: JsonSchemaNode): UiHints {
	const hints: UiHints = { ...kind.ui_hints };
	if (kind.kind === 'agent_context') {
		for (const key of ['opencode_json', 'claude_settings_json']) {
			hints[key] = { ...hints[key], advanced: true, group: 'Advanced settings' };
		}
		return hints;
	}
	const requiredFields = new Set(schema.required);
	const fields = Object.entries(schema.properties ?? {}).map(([key, node], index) => {
		const hint = hints[key];
		const auth =
			key === 'auth' ||
			(!hint?.advanced && (hint?.group === 'Authentication' || node[SECRET_MARK]));
		const required = requiredFields.has(key);
		if (auth || required) {
			hints[key] = {
				...hint,
				group: auth ? 'Authentication' : 'Required settings',
				advanced: false,
			};
		} else if (hint?.advanced && hint.group && hint.group !== 'Advanced') {
			hints[key] = { ...hint, group: `Advanced · ${hint.group}` };
		}
		return { key, priority: auth ? 0 : required ? 1 : 2, order: hint?.order ?? index };
	});
	fields.sort((a, b) => a.priority - b.priority || a.order - b.order);
	fields.forEach(({ key }, order) => {
		hints[key] = { ...hints[key], order };
	});
	return hints;
}

function focusName(field: HTMLDivElement | null) {
	field?.querySelector('input')?.focus();
	field?.scrollIntoView?.({ block: 'nearest' });
}

interface EditorFormProps extends EditorProps {
	kind: IntegrationKind;
	initialName: string;
	stale: boolean;
	initialConfig: Record<string, unknown>;
	entry?: IntegrationEntry;
	etag?: string;
}

function useIntegrationRequests({ scope, skillMode, entry, etag, kind, stale }: EditorFormProps) {
	const entryId = entry?.id;
	const [accessError, setAccessError] = useState(false);
	const probe = useTestIntegration(scope);
	const mutationOptions = skillMode ? { suppressErrorToast: true } : undefined;
	const createIntegration = useCreateIntegration(scope, mutationOptions);
	const updateIntegration = useUpdateIntegration(scope, mutationOptions);
	const saveError = updateIntegration.error ?? createIntegration.error;
	const conflict = [saveError, probe.error].some(
		(error) => error instanceof ApiRequestError && error.status === 412,
	);
	const message =
		saveErrorMessage(conflict, accessError, skillMode ? saveError : null) ??
		(stale && !skillMode
			? 'A newer version is available. Copy your changes and reopen this integration before testing again.'
			: undefined);
	const checkAccess = async () => {
		if (!skillMode) return;
		const allowed = await skillMode.checkAccess();
		setAccessError(!allowed);
		if (!allowed) throw new Error('Could not verify project management access');
	};
	const resetProbe = () => {
		if (!conflict) probe.reset();
	};
	const test = (body: Record<string, unknown> | undefined) => {
		if (!body) return;
		probe.mutate({
			source: 'draft',
			kind: kind.kind,
			config: body,
			...(entryId ? { id: entryId, etag } : {}),
		});
	};

	const persist = (name: string, config: Record<string, unknown>) =>
		entryId !== undefined
			? updateIntegration.mutateAsync({ id: entryId, etag, name, config })
			: createIntegration.mutateAsync({ kind: kind.kind, name, config });
	const handleSaveError = (error: unknown) => {
		if (
			skillMode &&
			error instanceof ApiRequestError &&
			(error.status === 403 || error.status === 401)
		)
			setAccessError(true);
	};
	return { probe, test, resetProbe, persist, conflict, message, checkAccess, handleSaveError };
}

function useDraftValidation(
	{ kind, initialConfig, entry, skillMode }: EditorFormProps,
	{
		name,
		config,
		hints,
		skills,
		ownership,
	}: {
		name: string;
		config: Record<string, unknown>;
		hints: UiHints;
		skills?: Skill[];
		ownership: ReturnType<typeof useSkillOwners>['data'];
	},
) {
	const schema = kind.json_schema as JsonSchemaNode;
	const [validationMode, setValidationMode] = useState<'save' | 'test' | null>(null);
	const form = useRef<HTMLFormElement>(null);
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
		const mode = requireName ? 'save' : 'test';
		if (Object.keys(validateDraft(requireName)).length > 0) {
			flushSync(() => setValidationMode(mode));
			form.current?.querySelector<HTMLButtonElement>('[role="alert"] button')?.focus();
			return;
		}
		setValidationMode(mode);
		if (skillMode && entry) return { ...initialConfig, skills };
		return asRecord(pruneForSubmit(schema, config));
	};

	return { form, errors, prepareConfig };
}

function EditorForm(props: EditorFormProps) {
	const {
		scope,
		kind,
		initialName,
		initialConfig,
		entry,
		etag,
		onDone,
		onOpenData,
		skillMode,
		stale,
	} = props;
	const { probe, test, resetProbe, persist, conflict, message, checkAccess, handleSaveError } =
		useIntegrationRequests(props);
	const entryId = entry?.id;
	const version = entry?.current_version;
	const impact = useOrgImpact(scope === 'org' ? entry : undefined);
	const editing = entryId !== undefined;
	const schema = kind.json_schema as JsonSchemaNode;
	const isAgentContext = kind.kind === 'agent_context';
	const hints = setupHints(kind, schema);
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
	const skillList = config.skills ?? [];
	const skills =
		isAgentContext && schema.properties?.skills && isSkillList(skillList) ? skillList : undefined;
	const owners = useSkillOwners(scope, entryId, name.trim(), !!skills, skillMode);
	const hasSkills = (skills?.length ?? 0) > 0;
	const checking =
		hasSkills && (owners.isFetching || !owners.isFetchedAfterMount || owners.isError);
	const ownership = owners.isFetchedAfterMount && owners.isSuccess ? owners.data : undefined;
	const taken = ownership?.taken;
	const [history, setHistory] = useState(false);
	const [localSaving, setLocalSaving] = useState(false);
	const isPending = skillMode?.saving ?? localSaving;
	const setSaving = skillMode?.setSaving ?? setLocalSaving;
	const openSkill = useRef<(index: number) => void>(null);
	const [baseline] = useState(() => JSON.stringify({ name: initialName, config: initialConfig }));
	const dirty = JSON.stringify({ name, config }) !== baseline;
	useIntegrationDirty(dirty);
	const candidate = draft && skills?.at(-1);
	const instructions = candidate && inspectSkill(candidate);
	const warnings = candidate ? draftWarnings(`${candidate.name}\n${candidate.content}`) : [];
	const hasCredentials = warnings.includes('possible credentials');
	const draftName = name.trim();
	const nameConflict = impact?.data?.connections.some(
		(item) => item.scope === 'org' && item.id !== entryId && item.name === draftName,
	);
	const impactBlocked = !!impact && (impact.blocked || stale || !!nameConflict);
	const restoreBlocked = conflict || stale || impactBlocked;
	const saveDisabled =
		(draft &&
			(!reviewed || !instructions?.body.trim() || !!instructions.warning || hasCredentials)) ||
		conflict ||
		impactBlocked ||
		checking ||
		(!!skillMode && (!dirty || (!editing && !hasSkills)));
	const { form, errors, prepareConfig } = useDraftValidation(props, {
		name,
		config,
		hints,
		skills,
		ownership,
	});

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

	const submit = async (body: Record<string, unknown>, openData: boolean) => {
		try {
			if (skills && hasSkills) {
				const peers = await checkOwners();
				if (peers.shadowsInherited || skills.some((skill) => peers.taken.has(skill.name))) return;
			} else {
				await checkAccess();
			}
			if (props.onSetupSave && !editing) return await props.onSetupSave(name.trim(), body);
			const saved = await persist(name.trim(), body);
			toast.success(editing ? 'Integration updated' : 'Integration added');
			if (!form.current) return;
			if (openData && onOpenData && saved.enabled && !saved.shadowed) onOpenData(saved.id);
			else finishSave(saved, skills ?? []);
		} catch (error) {
			handleSaveError(error);
		}
	};

	const save = (openData = false) => {
		if (isPending || saveDisabled) return;
		const body = prepareConfig({ requireName: true });
		if (!body) return;
		if (draft) {
			if (!candidate || !savedSkills || skills?.length !== savedSkills.length + 1) return;
			body.skills = [...savedSkills, candidate];
		}
		setSaving(true);
		void submit(body, openData).finally(() => setSaving(false));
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
								updatedAt: entry.updated_at,
								etag,
								config: initialConfig,
								skills: savedSkills,
								dirty,
								restoreState: impact?.loading ? 'checking' : restoreBlocked ? 'blocked' : 'ready',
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
	if (history && entry && etag && !skillMode) {
		return (
			<IntegrationHistory
				scope={scope}
				entry={entry}
				kind={kind}
				etag={etag}
				impact={impact}
				blocked={restoreBlocked}
				onBack={() => setHistory(false)}
				onDone={onDone}
			/>
		);
	}
	return (
		<form
			ref={form}
			inert={isPending}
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
				<div data-schema-field="__name" ref={editing || skillMode ? undefined : focusName}>
					<TextField
						label={skillMode ? 'Integration name' : 'Name'}
						placeholder={skillMode ? 'project-skills' : 'prod'}
						value={name}
						onChange={(value) => {
							resetProbe();
							setName(value);
							setReviewed(false);
						}}
						error={nameConflict ? 'Another org default already has this name.' : errors.__name}
					/>
				</div>
			)}
			{entry && etag && !skillMode && (
				<RevisionHistoryButton
					version={entry.current_version}
					dirty={dirty}
					onPress={() => setHistory(true)}
				/>
			)}
			{impact && (
				<OrgIntegrationImpact
					impact={impact}
					draftName={!nameConflict && INTEGRATION_NAME_RE.test(draftName) ? draftName : undefined}
				/>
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
					setConfig={(next) => {
						resetProbe();
						setConfig(next);
					}}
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
				probe={probe}
				stale={stale || conflict}
				authMethod={asRecord(config.auth)?.method}
				saveAndOpen={onOpenData ? () => save(true) : undefined}
				kind={kind}
				editing={editing}
				onTest={() => test(prepareConfig())}
				saveDraft={draft ? () => save() : undefined}
				isPending={isPending}
				showTiming={!impact}
				saveDisabled={saveDisabled}
			/>
		</form>
	);
}

function RevisionHistoryButton({
	version,
	dirty,
	onPress,
}: {
	version: number;
	dirty: boolean;
	onPress: () => void;
}) {
	return (
		<div className="flex items-center gap-2 text-sm">
			<Button type="button" size="sm" isDisabled={dirty} onPress={onPress}>
				Revision history
			</Button>
			<span className="text-muted-foreground">
				{dirty ? 'Save or discard changes to compare revisions.' : `Current revision · v${version}`}
			</span>
		</div>
	);
}

function IntegrationActions({
	onCancel,
	probe,
	authMethod,
	stale,
	saveAndOpen,
	kind,
	editing,
	onTest,
	saveDraft,
	isPending,
	showTiming,
	saveDisabled,
}: {
	onCancel?: () => void;
	probe: ReturnType<typeof useTestIntegration>;
	authMethod: unknown;
	stale: boolean;
	saveAndOpen?: () => void;
	kind: IntegrationKind;
	editing: boolean;
	onTest: () => void;
	saveDraft?: () => void;
	isPending: boolean;
	showTiming: boolean;
	saveDisabled: boolean;
}) {
	const unsupported = !kind.supports_test
		? 'Connection testing is unavailable for this integration. You can save without testing.'
		: kind.kind === 'snowflake' && authMethod !== 'oauth'
			? 'Snowflake connection tests require OAuth. You can save password and key pair configurations without testing.'
			: undefined;
	const capabilities = useCapabilitiesQuery(!!saveAndOpen && !!kind.supports_sql);
	const sqlAvailable = kind.supports_sql && capabilities.data?.data_browser?.query;
	const explore =
		(supportsTableBrowse(kind) || supportsObjectBrowse(kind) || sqlAvailable) &&
		authMethod !== 'oauth2_device_code';

	return (
		<div className="flex flex-col gap-3 border-t pt-4">
			{!onCancel && (
				<div className="space-y-1 text-xs text-muted-foreground">
					{!stale &&
						(unsupported ? <p>{unsupported}</p> : <ProbeStatus kind={kind} probe={probe} />)}
					{showTiming && (
						<p>
							{
								integrationTiming(kind.kind, 'Restart running notebook sessions to apply changes.')
									.text
							}
						</p>
					)}
				</div>
			)}
			<div className="flex flex-wrap justify-end gap-2">
				{onCancel && (
					<Button type="button" onPress={onCancel}>
						Cancel
					</Button>
				)}
				{!unsupported && !stale && (
					<Button
						type="button"
						variant="ghost"
						isPending={probe.isPending}
						isDisabled={isPending}
						onPress={onTest}
					>
						<FlaskConical className="size-4" aria-hidden />
						{probe.isPending ? 'Testing…' : 'Test connection'}
					</Button>
				)}
				<Button
					type={saveDraft ? 'button' : 'submit'}
					onPress={saveDraft}
					variant={saveAndOpen ? 'default' : 'primary'}
					isPending={isPending}
					isDisabled={saveDisabled}
				>
					{isPending
						? 'Saving…'
						: onCancel
							? 'Save skills'
							: editing
								? 'Save changes'
								: 'Add integration'}
				</Button>
				{saveAndOpen && (
					<Button
						type="button"
						variant="primary"
						isDisabled={isPending || saveDisabled}
						onPress={saveAndOpen}
					>
						{explore ? 'Save and explore' : 'Save and connect'}
					</Button>
				)}
			</div>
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

function probeScope(kind: IntegrationKind) {
	switch (kind.kind) {
		case 'postgres':
			return 'Connects to PostgreSQL and runs SELECT 1.';
		case 'clickhouse':
			return 'Requests the ClickHouse version with SELECT version().';
		case 'trino':
			return 'Requests Trino server information.';
		case 'iceberg_rest':
			return 'Requests the Iceberg catalog configuration.';
		case 'databricks':
		case 'google_sheets':
		case 'bigquery':
			return 'Checks metadata access only.';
		case 'pyspark':
			return 'Checks endpoint reachability without authenticating to Spark.';
		case 'snowflake':
			return 'Checks Snowflake OAuth authentication and any configured role and database.';
		case 'wandb':
		case 'huggingface':
			return 'Requests the current user profile.';
		case 'otlp_logs':
			return 'Sends an empty log request.';
	}
	if (supportsDataOperation(kind, 'objects'))
		return 'Lists storage locations or objects in the configured location.';
	if (kind.category === 'package_registry') return 'Requests the package repository index.';
	return 'Runs the provider’s connection check.';
}

function probeErrorMessage(error: Error) {
	if (error instanceof ApiRequestError && error.status === 429) {
		// The shared HTTP backoff can be shorter than the one-minute probe budget.
		const minutes = Math.ceil((error.retryAfterMs ?? 0) / 60_000);
		return `Too many connection tests. Try again in ${minutes > 1 ? `${minutes} minutes` : 'a minute'}.`;
	}
	return 'The server could not complete the check. Review the settings and try again.';
}

function ProbeStatus({
	kind,
	probe,
}: {
	kind: IntegrationKind;
	probe: ReturnType<typeof useTestIntegration>;
}) {
	const result = probe.data;
	const failed = probe.isError || result?.ok === false;
	return (
		<>
			<p>
				Test connection runs on the Hub server. {probeScope(kind)} It does not verify notebook
				access or permission to query your data.
			</p>
			{(failed || result) && (
				<p
					role={failed ? 'alert' : 'status'}
					className={failed ? 'text-destructive' : 'text-foreground'}
				>
					<strong>{failed ? 'Connection test failed' : 'Connection test passed'}</strong>
					{result?.latency_ms !== undefined && ` (${result.latency_ms} ms)`}
					{result?.details && ` — ${result.details}`}
					{probe.isError && ` — ${probeErrorMessage(probe.error)}`}
				</p>
			)}
		</>
	);
}
