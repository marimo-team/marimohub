import { SessionKeptRunningError } from '@/api/sessionStop';
import { NOTEBOOK_STATUS_FILTERS } from '@/api/routePrefetch';
import { TemplatePicker } from '@/components/Notebook/TemplatePicker';
import { CopyNotebookDialog } from '@/components/Notebook/CopyNotebookDialog';
import { MoveNotebookDialog } from '@/components/Notebook/MoveNotebookDialog';
import { TagFieldValue } from '@/lib/tagFieldValue';
import { TagsField } from '@/components/form/fields/TagsField';
import { hasNotebookPreviews } from '@/api/previews';
import { cachedProjectName, useCancelNotebookMove, useMoveNotebook } from '@/api/notebookMoves';
import { useProjectThumbnails } from '@/api/thumbnails';
import { Thumbnail } from '@/components/Notebook/Thumbnail';
import { ThumbnailDialog } from '@/components/Notebook/ThumbnailDialog';
import { lazy, Suspense, useMemo, useState, useTransition } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { usePrefetchQuery, useQueryClient } from '@tanstack/react-query';
import { FileTrigger } from 'react-aria-components';
import { toast } from 'sonner';
import { z } from 'zod';
import {
	AppWindow,
	CalendarClock,
	Camera,
	ChevronDown,
	Container,
	Code2,
	Copy,
	Cpu,
	Database,
	Download,
	FileDown,
	FileText,
	FolderArchive,
	FolderInput,
	FolderSearch,
	GitBranch,
	History,
	Image,
	LayoutTemplate,
	MoreHorizontal,
	Pencil,
	Play,
	Plus,
	Power,
	RefreshCw,
	Settings,
	Tags,
	Trash2,
	Upload,
	X,
} from 'lucide-react';
import {
	Button,
	DropdownMenu,
	IconButton,
	LinkButton,
	ConfirmDialog,
	EmptyState,
	ListFilters,
	ListResults,
	Page,
	Protect,
	SessionStatusDot,
} from '@/components/ui';
import {
	FormDialog,
	ConfirmDialog as FormConfirmDialog,
	optionalText,
	requiredText,
	schemaValidators,
	useAppForm,
	useSeedOnOpen,
} from '@/components/form';
import {
	useProjectContentQueries,
	projectSessionsQueryOptions,
	useCreateNotebook,
	useCopyNotebook,
	useTemplatePreview,
	useUpdateNotebook,
	useDuplicateNotebook,
	useDeleteNotebook,
	useDownloadNotebookFile,
	useDownloadOutputsHtml,
	useDownloadWorkspace,
	useUpdateProject,
	useDeleteProject,
	useProjectSessionsQuery,
	useRestartApp,
	useRestartSession,
	useStopSession,
	useUsersQuery,
	useCapabilitiesQuery,
} from '@/api/hooks';
import { AppSessionIndicator } from './AppSessionIndicator';
import { NotebookCollection } from './NotebookCollection';
import { EditNotebookTagsDialog } from '@/components/Notebook/EditNotebookTagsDialog';
import { RenameNotebookDialog } from '@/components/Notebook/RenameNotebookDialog';
import { ChangeBaseImageDialog } from '@/components/Notebook/ChangeBaseImageDialog';
import { baseImageOptions, DEFAULT_BASE_IMAGE } from '@/components/Notebook/baseImage';
import { ChangeComputeProfileDialog } from '@/components/Notebook/ChangeComputeProfileDialog';
import {
	computeProfileOptions,
	DEFAULT_COMPUTE_PROFILE,
	hasSeparateAppProfiles,
	modeComputeProfile,
	modeComputeProfiles,
} from '@/components/Notebook/computeProfiles';
import { GitSourcePopover } from '@/components/Notebook/GitSourcePopover';
import { SyncedNotebookDialog } from '@/components/Notebook/SyncedNotebookDialog';
import type { SyncedNotebookCreated } from '@/components/Notebook/SyncedNotebookDialog';
import { SyncSettingsDialog } from '@/components/Notebook/SyncSettingsDialog';
import { VersionHistoryDialog } from '@/components/Notebook/VersionHistoryDialog';
import { useDialogTarget } from '@/hooks/useDialogTarget';
import { useDisclosure } from '@/hooks/useDisclosure';
import { useListFilters } from '@/hooks/useListFilters';
import { syncUrl } from '@/lib/links';
import { sessionConnectionHint, sessionsByNotebook } from '@/lib/sessions';
import { canEditProject, canManageProject, canReadProjectSource, canUseApps } from '@/lib/roles';
import { cn } from '@/lib/utils';
import { notebookAppUrl } from '@/lib/notebookUrls';
import type { DropdownMenuOption } from '@/components/ui';
import type { NotebookEntry, NotebookTemplate, Session } from '@/types';

const ImportNotebooksDialog = lazy(() => import('./ImportNotebooksDialog'));
const WorkspaceBrowserDialog = lazy(
	() => import('@/components/WorkspaceBrowser/WorkspaceBrowserDialog'),
);

const MAX_UPLOAD_BYTES = 1_000_000;

function notebookHistoryActions(jobsAvailable: boolean): DropdownMenuOption[] {
	return [
		{ id: 'view-snapshot', label: 'View static outputs', icon: Camera },
		{ id: 'history', label: 'Version history', icon: History },
		{ id: 'jobs', can: jobsAvailable, label: 'Jobs & schedules', icon: CalendarClock },
	];
}

const notebookDownload: DropdownMenuOption = {
	id: 'download',
	label: 'Download',
	icon: Download,
	submenu: [
		{ id: 'download-file', label: 'Notebook file', icon: FileText },
		{ id: 'download-outputs', label: 'Outputs (HTML)', icon: FileDown },
		{ id: 'download-workspace', label: 'Workspace', icon: FolderArchive },
	],
};

const projectSchema = z.object({
	// Resolve the live binding at validation time: production chunks can evaluate cyclically.
	tags: z.custom<TagFieldValue>((value) => value instanceof TagFieldValue),
	name: requiredText('Project name'),
	description: optionalText(),
});
const notebookNameSchema = z.object({
	name: requiredText('Notebook name'),
	baseImage: z.string(),
	computeProfile: z.string(),
});

const NEW_NOTEBOOK_CODE = (name: string) => {
	const heading = JSON.stringify(`# ${name}`);
	return `import marimo\n\napp = marimo.App(width="medium", sql_output="native")\n\n\nwith app.setup:\n    import marimo as mo\n\n\n@app.cell(hide_code=True)\ndef _():\n    mo.md(${heading})\n    return\n\n\nif __name__ == "__main__":\n    app.run()\n`;
};

function templateCopyKey() {
	// randomUUID is unavailable when the hub is served over HTTP on a LAN.
	const bytes = crypto.getRandomValues(new Uint8Array(16));
	return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function useProjectContent() {
	const { pid } = useParams<{ pid: string }>();
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const {
		filters,
		setFilters: updateFilters,
		filtersActive,
	} = useListFilters(NOTEBOOK_STATUS_FILTERS);
	const [filtersPending, startFilterTransition] = useTransition();
	const setFilters: typeof updateFilters = (values) =>
		startFilterTransition(() => updateFilters(values));

	// Dialogs acting on a row use useDialogTarget; plain ones use useDisclosure.
	const uploadModal = useDisclosure();
	const importModal = useDisclosure();
	const thumbnailModal = useDialogTarget<NotebookEntry>();
	const [gallery, setGallery] = useState(() => {
		try {
			return localStorage.getItem('notebook-view') === 'gallery';
		} catch {
			return false;
		}
	});
	const thumbnails = useProjectThumbnails(pid!, gallery);
	const [templateMode, setTemplateMode] = useState(false);
	const [inactiveName, setInactiveName] = useState('');
	const [template, setTemplate] = useState<NotebookTemplate | null>(null);
	const [uploadedCode, setUploadedCode] = useState<string | null>(null);
	const [uploadedFileName, setUploadedFileName] = useState<string | null>(null);
	const deleteModal = useDialogTarget<NotebookEntry>();
	const tagsModal = useDialogTarget<NotebookEntry>();
	const renameModal = useDialogTarget<NotebookEntry>();
	const copyModal = useDialogTarget<NotebookEntry>();
	const moveModal = useDialogTarget<NotebookEntry>();
	const baseImageModal = useDialogTarget<NotebookEntry>();
	const computeProfileModal = useDialogTarget<NotebookEntry>();
	const historyModal = useDialogTarget<NotebookEntry>();
	const workspaceBrowser = useDialogTarget<NotebookEntry>();
	const syncedCreateModal = useDisclosure();
	const syncSettings = useDialogTarget<{ notebookId: string; title: string; token?: string }>();
	const stopModal = useDialogTarget<{ notebook: NotebookEntry; session: Session }>();
	// The shared app's stop/restart confirm — separate from the edit-kernel stop
	// so the copy can warn about disconnecting other people.
	const appModal = useDialogTarget<{
		action: 'stop' | 'restart';
		notebook: NotebookEntry;
		session: Session;
	}>();
	// Project-level edit/delete (this page's project, not the notebooks).
	const editProjectModal = useDisclosure();
	const deleteProjectModal = useDisclosure();

	usePrefetchQuery(projectSessionsQueryOptions(pid!));
	const { data: sessions, isLoading: sessionsLoading } = useProjectSessionsQuery(pid!);
	const [
		{ data: project },
		{ data: notebooks, isFetching, hasNextPage, fetchNextPage, isFetchingNextPage, isError, error },
	] = useProjectContentQueries(pid!, filters);
	const notebooksFetching = filtersPending || isFetching;
	const createNotebook = useCreateNotebook(pid!);
	const preview = useTemplatePreview(templateMode ? template : null);
	const readyTemplate = preview.isSuccess ? template : null;
	const createFromTemplate = useCopyNotebook(template?.project_id ?? pid!);
	const markTemplate = useUpdateNotebook(pid!);
	const creatingNotebook = createNotebook.isPending || createFromTemplate.isPending;
	const duplicateNotebook = useDuplicateNotebook(pid!);
	const deleteNotebook = useDeleteNotebook(pid!);
	const resumeMove = useMoveNotebook(pid!);
	const cancelMove = useCancelNotebookMove(pid!);
	const downloadNotebookFile = useDownloadNotebookFile(pid!);
	const downloadOutputsHtml = useDownloadOutputsHtml(pid!);
	const downloadWorkspace = useDownloadWorkspace(pid!);
	const updateProject = useUpdateProject();
	const deleteProject = useDeleteProject();
	const { data: capabilities } = useCapabilitiesQuery();
	const canManage = canManageProject(project.your_role);
	const canEdit = canEditProject(project.your_role);
	const canCreateWorkingBranch =
		canEdit && !!capabilities?.source_control?.working_branch_providers?.length;
	const sandboxImages = capabilities?.sandbox_images ?? [];
	const offersImageChoice = sandboxImages.length > 1;
	const computeProfiles = capabilities?.compute_profiles ?? [];
	const canChooseComputeProfile = capabilities?.compute_profile_override === 'editors' && canEdit;
	const offersComputeChoice =
		canChooseComputeProfile &&
		(computeProfiles.length > 1 || modeComputeProfiles(capabilities, 'app').length > 1);
	// Re-bound each render to the notebook in the stop dialog; only fired on confirm.
	const stopSession = useStopSession(pid!, stopModal.target?.notebook.id ?? '');
	const stopAppSession = useStopSession(pid!, appModal.target?.notebook.id ?? '');
	const restartAppSession = useRestartApp(pid!, appModal.target?.notebook.id ?? '');
	const restartComputeSession = useRestartSession(pid!);
	// Per-session actions render from the server-evaluated `session.can` grants.
	// Start has no session to carry grants, so it derives from the evaluated
	// admission row in capabilities. The server enforces all of it regardless.
	const canStartApps = canUseApps(project.your_role, capabilities);

	const openNotebooksAsApps = capabilities?.project_notebook_target === 'app' && canStartApps;

	const dataBrowserAvailable =
		capabilities?.data_browser?.available && canReadProjectSource(project.your_role);
	const jobsAvailable = capabilities?.jobs?.available ?? false;

	const projectTags = useMemo(() => TagFieldValue.fromTags(project.tags), [project.tags]);
	const projectFormValues = {
		name: project.name,
		description: project.description,
		tags: projectTags,
	};
	const editProjectForm = useAppForm({
		defaultValues: projectFormValues,
		validators: schemaValidators(projectSchema),
		onSubmit: async ({ value }) => {
			const name = value.name.trim();
			try {
				await updateProject.mutateAsync({
					projectId: pid!,
					name,
					description: value.description.trim(),
					tags: value.tags.tags,
				});
				toast.success(`Updated project "${name}"`);
				editProjectModal.close();
			} catch {
				return;
			}
		},
	});
	useSeedOnOpen(editProjectForm, editProjectModal.isOpen, projectFormValues);

	const deleteProjectForm = useAppForm({
		defaultValues: { confirmName: '' },
		// Empty message: a mismatch only gates the button, it shouldn't flash a red
		// error while the user is still typing the name.
		validators: schemaValidators(
			z.object({ confirmName: z.literal(project.name, { error: () => '' }) }),
		),
		onSubmit: async () => {
			try {
				await deleteProject.mutateAsync(pid!);
				toast.success(`Deleted "${project.name}"`);
				void navigate('/projects');
			} catch {
				return;
			}
		},
	});
	useSeedOnOpen(deleteProjectForm, deleteProjectModal.isOpen, { confirmName: '' });

	const createNotebookForm = useAppForm({
		defaultValues: {
			name: '',
			baseImage: DEFAULT_BASE_IMAGE,
			computeProfile: DEFAULT_COMPUTE_PROFILE,
		},
		validators: schemaValidators(notebookNameSchema),
		onSubmit: async ({ value }) => {
			const name = value.name.trim();
			try {
				if (templateMode) {
					if (!readyTemplate) return;
					const previous = createFromTemplate.variables;
					await createFromTemplate.mutateAsync({
						notebookId: readyTemplate.id,
						destination: pid!,
						title: name,
						fromTemplate: true,
						idempotencyKey:
							previous?.title === name &&
							previous.destination === pid &&
							previous.notebookId === readyTemplate.id
								? previous.idempotencyKey
								: templateCopyKey(),
					});
				} else {
					await createNotebook.mutateAsync({
						title: name,
						description: name,
						code: uploadedCode ?? NEW_NOTEBOOK_CODE(name),
						...(value.baseImage !== DEFAULT_BASE_IMAGE ? { base_image: value.baseImage } : {}),
						...(value.computeProfile !== DEFAULT_COMPUTE_PROFILE
							? { compute_profile: value.computeProfile }
							: {}),
					});
				}
				toast.success(`Created "${name}"`);
				closeCreateModal();
			} catch {
				return;
			}
		},
	});
	useSeedOnOpen(createNotebookForm, uploadModal.isOpen, {
		name: '',
		baseImage: DEFAULT_BASE_IMAGE,
		computeProfile: DEFAULT_COMPUTE_PROFILE,
	});

	// Map each notebook to its "most alive" session so a row shows the strongest state.
	const sessionByNotebook = useMemo(() => sessionsByNotebook(sessions), [sessions]);
	const computeTarget = computeProfileModal.target;
	const computeLive = computeTarget ? sessionByNotebook.get(computeTarget.id) : undefined;
	const computeEditSession = computeLive?.edit?.can?.stop ? computeLive.edit : undefined;
	const computeAppSession =
		computeLive?.apps?.length === 1 && computeLive.apps[0].can?.stop
			? computeLive.apps[0]
			: undefined;

	// Resolve every author (and session starter) shown on the page in one batch,
	// so opaque user ids render as names.
	const { data: users, isLoading: usersLoading } = useUsersQuery([
		...(notebooks ?? []).map((nb) => nb.author),
		...(sessions ?? []).map((s) => s.user_id),
	]);

	const closeCreateModal = () => {
		setTemplateMode(false);
		setInactiveName('');
		setTemplate(null);
		createFromTemplate.reset();
		setUploadedCode(null);
		setUploadedFileName(null);
		uploadModal.close();
	};

	const handleFileSelect = async (files: FileList | null) => {
		const file = files?.[0];
		if (!file) return;
		if (file.size > MAX_UPLOAD_BYTES) {
			toast.error('File is too large (max 1 MB).');
			return;
		}
		const text = await file.text();
		setUploadedCode(text);
		setUploadedFileName(file.name);
		if (!createNotebookForm.getFieldValue('name').trim()) {
			createNotebookForm.setFieldValue('name', file.name.replace(/\.py$/, ''));
		}
	};

	const clearUploadedFile = () => {
		setUploadedCode(null);
		setUploadedFileName(null);
	};

	const handleDelete = () => {
		const nb = deleteModal.target;
		if (!nb) return;

		deleteNotebook.mutate(nb.id, {
			onSuccess: () => {
				toast.success(`Deleted "${nb.title}"`);
				deleteModal.close();
			},
		});
	};

	const handleDuplicate = (nb: NotebookEntry) => {
		// Loading feedback only — the error toast comes from the global mutation cache.
		const loadingToast = toast.loading(`Duplicating "${nb.title}"...`);
		duplicateNotebook.mutate(
			{ notebookId: nb.id },
			{
				onSuccess: () => toast.success(`Duplicated "${nb.title}"`, { id: loadingToast }),
				onError: () => toast.dismiss(loadingToast),
			},
		);
	};

	const handleResumeMove = (nb: NotebookEntry, destination: string) => {
		resumeMove.mutate(
			{ notebookId: nb.id, destination, updatedAt: nb.updated_at },
			{
				onSuccess: () => toast.success(`Moved "${nb.title}"`),
				onError: (error) => toast.error(error.message),
			},
		);
	};

	const handleCancelMove = (nb: NotebookEntry, destination: string) => {
		cancelMove.mutate(
			{ notebookId: nb.id, destination },
			{ onSuccess: () => toast.success(`Cancelled the move of "${nb.title}"`) },
		);
	};

	const handleDownloadFile = (nb: NotebookEntry) => {
		downloadNotebookFile.mutate({ notebookId: nb.id, title: nb.title });
	};

	const handleDownloadOutputs = (nb: NotebookEntry) => {
		downloadOutputsHtml.mutate({ notebookId: nb.id, title: nb.title });
	};

	const handleDownloadWorkspace = (nb: NotebookEntry) => {
		const loadingToast = toast.loading(`Preparing workspace for "${nb.title}"...`);
		downloadWorkspace.mutate(
			{ notebookId: nb.id, title: nb.title },
			{
				onSuccess: () => toast.success('Workspace downloaded', { id: loadingToast }),
				onError: () => toast.dismiss(loadingToast),
			},
		);
	};

	const handleStop = () => {
		const stop = stopModal.target;
		if (!stop) return;

		stopSession.mutate(stop.session.session_id, {
			onSuccess: () => {
				toast.success(`Stopped "${stop.notebook.title}"`);
				stopModal.close();
			},
			onError: (error) => {
				if (error instanceof SessionKeptRunningError) stopModal.close();
			},
		});
	};

	const handleAppAction = () => {
		if (!appModal.target) return;
		const { action, notebook, session } = appModal.target;
		const mutation = action === 'stop' ? stopAppSession : restartAppSession;
		mutation.mutate(session.session_id, {
			onSuccess: () => {
				toast.success(
					action === 'stop'
						? `Stopped the app for "${notebook.title}"`
						: `Restarted the app for "${notebook.title}"`,
				);
				appModal.close();
			},
		});
	};

	const handleComputeRestart = (computeRestartSession: Session) => {
		if (!computeTarget || !computeRestartSession) return;
		if (computeRestartSession.mode === 'app') {
			appModal.open({
				action: 'restart',
				notebook: computeTarget,
				session: computeRestartSession,
			});
			return;
		}
		void restartComputeSession
			.mutateAsync({
				notebookId: computeTarget.id,
				sessionId: computeRestartSession.session_id,
			})
			.then(() => toast.success(`Restarted the session for "${computeTarget.title}"`))
			.catch(() => {});
	};

	const handleSyncedCreated = (result: SyncedNotebookCreated) => {
		syncedCreateModal.close();
		if (result.syncMode === 'push') {
			syncSettings.open({
				notebookId: result.notebookId,
				title: result.title,
				token: result.token,
			});
		}
	};

	const handleNotebookAction = (nb: NotebookEntry, key: string, stoppableEdit?: Session) => {
		if (key === 'browser-edit') {
			void navigate(`/projects/${pid}/notebooks/${nb.id}/browser`);
		} else if (key === 'thumbnail') thumbnailModal.open(nb);
		else if (key === 'tags') tagsModal.open(nb);
		else if (key === 'rename') renameModal.open(nb);
		else if (key === 'template') {
			markTemplate.mutate(
				{ notebookId: nb.id, is_template: !nb.is_template },
				{
					onSuccess: () =>
						toast.success(nb.is_template ? 'Removed from templates' : 'Marked as template'),
				},
			);
		} else if (key === 'copy') copyModal.open(nb);
		else if (key === 'move') moveModal.open(nb);
		else if (key === 'resume-move' && nb.moving)
			handleResumeMove(nb, nb.moving.destination_project_id);
		else if (key === 'cancel-move' && nb.moving)
			handleCancelMove(nb, nb.moving.destination_project_id);
		else if (key === 'duplicate') handleDuplicate(nb);
		else if (key === 'stop-kernel' && stoppableEdit)
			stopModal.open({ notebook: nb, session: stoppableEdit });
		else if (key === 'run-app' || key === 'open-app')
			void navigate(notebookAppUrl(pid!, nb.id), { state: { title: nb.title } });
		else if (key === 'stop-app') {
			const apps = sessionByNotebook.get(nb.id)?.apps;
			const app = apps?.length === 1 ? apps[0] : undefined;
			if (app) appModal.open({ action: 'stop', notebook: nb, session: app });
		} else if (key === 'view-snapshot')
			void navigate(`/projects/${pid}/notebooks/${nb.id}/snapshot`, {
				state: { title: nb.title },
			});
		else if (key === 'change-image') baseImageModal.open(nb);
		else if (key === 'change-compute') computeProfileModal.open(nb);
		else if (key === 'history') historyModal.open(nb);
		else if (key === 'previews')
			void navigate(`/projects/${pid}/notebooks/${nb.id}/previews`, { state: { title: nb.title } });
		else if (key === 'jobs')
			void navigate(`/projects/${pid}/notebooks/${nb.id}/jobs`, { state: { title: nb.title } });
		else if (key === 'browse-files') workspaceBrowser.open(nb);
		else if (key === 'sync-settings') syncSettings.open({ notebookId: nb.id, title: nb.title });
		else if (key === 'download-file') handleDownloadFile(nb);
		else if (key === 'download-outputs') handleDownloadOutputs(nb);
		else if (key === 'download-workspace') handleDownloadWorkspace(nb);
		else if (key === 'delete') deleteModal.open(nb);
	};

	const notebookActions = (nb: NotebookEntry): DropdownMenuOption[][] => {
		const live = sessionByNotebook.get(nb.id);
		const app = live?.app;
		// Session polling can leave these actions about five seconds stale. Starting
		// an app is idempotent, while a raced stop is surfaced by the existing toast.
		return [
			[
				{
					id: 'browser-edit',
					can: canEdit && nb.source_type === 'local' && !!capabilities?.browser_runtime_url,
					label: 'Edit in browser',
					icon: Code2,
					isDisabled: !!live?.edit || !!nb.moving,
				},
				{
					id: 'stop-kernel',
					can: !!live?.edit?.can?.stop,
					label: 'Shut down kernel',
					icon: Power,
					danger: true,
				},
				{ id: 'run-app', can: canStartApps && !app, label: 'Run as app', icon: Play },
				{ id: 'open-app', can: canStartApps && !!app, label: 'Open app', icon: AppWindow },
				{
					id: 'stop-app',
					can: live?.apps?.length === 1 && !!app?.can?.stop,
					label: 'Stop app',
					icon: Power,
					danger: true,
				},
				{ id: 'browse-files', label: 'Browse files', icon: FolderSearch },
				...notebookHistoryActions(jobsAvailable),
				{
					id: 'previews',
					can: nb.source_type === 'git' && hasNotebookPreviews(capabilities),
					label: 'Previews',
					icon: GitBranch,
				},
			],
			[
				{ id: 'rename', can: canEdit, label: 'Rename', icon: Pencil },
				{
					id: 'details',
					label: 'Notebook details',
					icon: FileText,
					submenu: [
						{ id: 'tags', can: canEdit, label: 'Edit tags', icon: Tags },
						{ id: 'thumbnail', can: canEdit, label: 'Edit thumbnail', icon: Image },
						{
							id: 'template',
							can: canManage && !nb.moving && nb.status === 'active',
							isDisabled: markTemplate.isPending,
							label: nb.is_template ? 'Unmark as template' : 'Mark as template',
							icon: LayoutTemplate,
						},
					],
				},
				{
					id: 'copy-or-move',
					label: 'Copy or move',
					icon: Copy,
					submenu: [
						{ id: 'duplicate', can: canEdit, label: 'Duplicate', icon: Copy },
						{ id: 'copy', can: !nb.moving, label: 'Copy to project…', icon: FolderInput },
						{
							id: 'move',
							can: canManage && !nb.moving,
							label: 'Move to project…',
							icon: FolderInput,
						},
					],
				},
				{
					id: 'resume-move',
					can: canManage && !!nb.moving,
					label: 'Resume move',
					icon: FolderInput,
					// A second resume while the first holds the lease fails with a misleading 409.
					isDisabled: resumeMove.isPending && resumeMove.variables?.notebookId === nb.id,
				},
				{ id: 'cancel-move', can: canManage && !!nb.moving, label: 'Cancel move', icon: X },
				{
					id: 'environment',
					label: 'Environment',
					icon: Settings,
					submenu: [
						{
							id: 'change-image',
							can: canEdit && sandboxImages.length > 0,
							label: 'Change base image',
							icon: Container,
						},
						{ id: 'change-compute', can: offersComputeChoice, label: 'Change compute…', icon: Cpu },
					],
				},
				{
					id: 'sync-settings',
					can: nb.source_type === 'git',
					label: 'Sync settings',
					icon: RefreshCw,
				},
				notebookDownload,
			],
			[{ id: 'delete', can: canEdit, label: 'Delete', icon: Trash2, danger: true }],
		];
	};

	return (
		<Page
			width="wide"
			title={project.name}
			subtitle={project.description !== project.name ? project.description : undefined}
			titleActions={
				<Protect can={canManage}>
					<IconButton label="Edit project" tooltip="Edit project" onPress={editProjectModal.open}>
						<Pencil className="size-4" />
					</IconButton>
					<IconButton
						label="Delete project"
						tooltip="Delete project"
						tone="danger"
						onPress={deleteProjectModal.open}
					>
						<Trash2 className="size-4" />
					</IconButton>
				</Protect>
			}
			actions={
				<div className="flex items-center gap-1.5">
					{dataBrowserAvailable && (
						<LinkButton to={`/projects/${pid}/data`} aria-label="Browse data">
							<Database className="size-4" />
							<span className="max-sm:hidden">Browse data</span>
						</LinkButton>
					)}
					<Protect can={canEdit}>
						<Button variant="primary" onPress={uploadModal.open}>
							<Plus className="size-4" />
							New Notebook
						</Button>
						<DropdownMenu
							label="More create options"
							icon={<ChevronDown className="size-4" />}
							triggerClassName="size-9 rounded-md border border-input bg-background hover:border-primary hover:text-primary"
							options={[
								{ id: 'import', label: 'Import notebooks', icon: Upload },
								{
									id: 'synced',
									can: canManage || canCreateWorkingBranch,
									label: canManage ? 'Sync from git repo' : 'New working branch',
									icon: GitBranch,
								},
							]}
							onAction={(key) => {
								if (key === 'import') importModal.open();
								if (key === 'synced') syncedCreateModal.open();
							}}
						/>
					</Protect>
				</div>
			}
		>
			{thumbnailModal.target && (
				<ThumbnailDialog
					projectId={pid!}
					notebookId={thumbnailModal.target.id}
					isOpen={thumbnailModal.isOpen}
					onClose={thumbnailModal.close}
				/>
			)}
			<ListFilters
				label="Filter notebooks"
				itemName="notebook"
				values={filters}
				statuses={NOTEBOOK_STATUS_FILTERS}
				resultCount={notebooks.length}
				hasMoreResults={hasNextPage}
				resultsId="notebook-results"
				isLoading={false}
				isFetching={notebooksFetching}
				onChange={setFilters}
				actions={
					<fieldset className="flex gap-1" aria-label="Notebook view">
						{(['List', 'Gallery'] as const).map((view) => (
							<Button
								key={view}
								size="sm"
								variant={gallery === (view === 'Gallery') ? 'default' : 'ghost'}
								aria-pressed={gallery === (view === 'Gallery')}
								onPress={() => {
									setGallery(view === 'Gallery');
									try {
										localStorage.setItem('notebook-view', view.toLowerCase());
									} catch {}
								}}
							>
								{view}
							</Button>
						))}
					</fieldset>
				}
			/>

			<ListResults
				contained={gallery}
				gallery={gallery}
				count={notebooks.length}
				emptyState={
					<EmptyState
						icon={<FileText />}
						message="No notebooks yet"
						description={
							canEdit
								? 'Create a notebook, upload a .py file, or import a folder with supporting files.'
								: 'No notebooks are available in this project yet.'
						}
						action={
							canEdit && (
								<div className="flex flex-wrap justify-center gap-2">
									<Button variant="default" onPress={uploadModal.open}>
										<Plus className="size-4" />
										Create your first notebook
									</Button>
									<Button onPress={importModal.open}>
										<Upload className="size-4" />
										Import a folder
									</Button>
								</div>
							)
						}
					/>
				}
				isFetching={notebooksFetching}
				isFiltered={filtersActive}
				isLoading={false}
				itemName="notebook"
				onReset={() => setFilters({})}
				resultsId="notebook-results"
			>
				<NotebookCollection
					gallery={gallery}
					items={notebooks.map((nb) => {
						const notebookPath = `/projects/${pid}/notebooks/${nb.id}`;
						const live = nb.status === 'deleted' ? undefined : sessionByNotebook.get(nb.id);
						const stoppableEdit = live?.edit?.can?.stop ? live.edit : undefined;
						return {
							notebook: nb,
							user: users?.[nb.author],
							usersLoading,
							to: openNotebooksAsApps ? notebookAppUrl(pid!, nb.id) : notebookPath,
							movingTo: nb.moving
								? (cachedProjectName(queryClient, nb.moving.destination_project_id) ??
									nb.moving.destination_project_id)
								: undefined,
							leading:
								nb.status === 'deleted' ? undefined : nb.source_type === 'git' ? (
									<GitSourcePopover
										projectId={pid!}
										notebookId={nb.id}
										canSync={canEdit}
										triggerClassName="shrink-0 cursor-pointer rounded-lg"
										trigger={
											<span className="flex size-9 items-center justify-center rounded-lg bg-muted text-muted-foreground transition-colors group-hover:bg-primary/10 group-hover:text-primary">
												<GitBranch className="size-4" />
											</span>
										}
									/>
								) : undefined,
							preview:
								gallery && nb.status !== 'deleted' ? (
									<Thumbnail
										projectId={pid!}
										notebookId={nb.id}
										title={nb.title}
										metadata={thumbnails.data?.[nb.id]}
										refreshedAt={thumbnails.dataUpdatedAt}
									/>
								) : undefined,
							showSessions:
								nb.status !== 'deleted' &&
								(sessionsLoading ||
									!!live?.apps?.length ||
									(!!live?.edit && !['terminated', 'expired'].includes(live.edit.status))),
							sessions:
								nb.status === 'deleted' ? null : (
									<>
										{live?.apps?.map((appSession) => (
											<AppSessionIndicator
												key={appSession.session_id}
												session={appSession}
												canControl={appSession.can?.stop ?? false}
												editActive={!!live.persistentEdit}
												profiles={modeComputeProfiles(capabilities, 'app')}
												appProfilesConfigured={hasSeparateAppProfiles(capabilities)}
												allowComputeOverride={capabilities?.compute_profile_override === 'editors'}
												selectedProfileName={modeComputeProfile(
													nb,
													'app',
													hasSeparateAppProfiles(capabilities),
												)}
												onStop={() =>
													appModal.open({ action: 'stop', notebook: nb, session: appSession })
												}
												onRestart={() =>
													appModal.open({ action: 'restart', notebook: nb, session: appSession })
												}
											/>
										))}
										<SessionStatusDot
											session={live?.edit}
											loading={sessionsLoading}
											profiles={computeProfiles}
											selectedProfileName={
												canChooseComputeProfile ? nb.compute_profile : computeProfiles[0]?.name
											}
										/>
									</>
								),
							actions:
								nb.status === 'deleted' ? (
									<DropdownMenu
										label={`Historical actions for ${nb.title}`}
										icon={<MoreHorizontal className="size-4" />}
										groups={[notebookHistoryActions(false), [notebookDownload]]}
										onAction={(key) => handleNotebookAction(nb, key)}
									/>
								) : (
									<>
										{openNotebooksAsApps && canEdit && !nb.moving && (
											<LinkButton
												to={notebookPath}
												state={{ title: nb.title }}
												variant="ghost"
												size="sm"
												aria-label={`Edit ${nb.title}`}
												className="px-2"
											>
												<Pencil className="size-4" />
												<span className="max-sm:sr-only">Edit</span>
											</LinkButton>
										)}
										{/* Inline shutdown is edit-only; app controls live in the menu. */}
										{stoppableEdit && (
											<IconButton
												label="Shut down kernel"
												tooltip="Shut down kernel"
												tone="danger"
												onPress={() => stopModal.open({ notebook: nb, session: stoppableEdit })}
											>
												<Power className="size-4" />
											</IconButton>
										)}
										<DropdownMenu
											label={`Notebook actions for ${nb.title}`}
											icon={<MoreHorizontal className="size-4" />}
											groups={notebookActions(nb)}
											onAction={(key) => handleNotebookAction(nb, key, stoppableEdit)}
										/>
									</>
								),
						};
					})}
				/>
			</ListResults>
			{isError && (
				<p role="alert" className="text-sm text-destructive">
					{error?.message}
				</p>
			)}
			{hasNextPage && (
				<Button isDisabled={isFetchingNextPage} onPress={() => void fetchNextPage()}>
					{isFetchingNextPage ? 'Loading…' : 'Load more notebooks'}
				</Button>
			)}

			{importModal.isOpen && (
				<Suspense fallback={null}>
					<ImportNotebooksDialog
						projectId={pid!}
						projectName={project.name}
						onClose={importModal.close}
					/>
				</Suspense>
			)}
			<FormDialog
				form={createNotebookForm}
				isPending={creatingNotebook}
				submitDisabled={templateMode && !readyTemplate}
				isOpen={uploadModal.isOpen}
				onClose={closeCreateModal}
				title="Create New Notebook"
				submitLabel="Create"
				pendingLabel="Creating..."
				width="lg"
			>
				<div className="flex gap-1 rounded-lg bg-muted p-1">
					{[
						{ mode: false, label: 'Blank or file', icon: FileText },
						{ mode: true, label: 'From template', icon: LayoutTemplate },
					].map(({ mode, label, icon: Icon }) => (
						<Button
							key={label}
							variant="ghost"
							aria-pressed={templateMode === mode}
							className={cn(
								'flex-1 max-sm:px-1 max-sm:text-xs',
								templateMode === mode && 'bg-card text-foreground shadow-sm',
							)}
							isDisabled={creatingNotebook}
							onPress={() => {
								if (mode === templateMode) return;
								setInactiveName(createNotebookForm.getFieldValue('name'));
								createNotebookForm.setFieldValue('name', inactiveName);
								setTemplateMode(mode);
							}}
						>
							<Icon className="size-4 max-[380px]:hidden" />
							{label}
						</Button>
					))}
				</div>
				{templateMode && (
					<TemplatePicker
						selected={template}
						preview={preview}
						onSelect={(next) => {
							createFromTemplate.reset();
							const name = createNotebookForm.getFieldValue('name');
							if (!name.trim() || name === template?.title)
								createNotebookForm.setFieldValue('name', next?.title ?? '');
							setTemplate(next);
						}}
						error={createFromTemplate.error}
						isPending={createFromTemplate.isPending}
					/>
				)}
				{(!templateMode || template) && (
					<createNotebookForm.AppField name="name">
						{(f) => <f.TextField label="Notebook Name" placeholder="my_analysis" autoFocus />}
					</createNotebookForm.AppField>
				)}
				{!templateMode && (
					<>
						{offersImageChoice && (
							<createNotebookForm.AppField name="baseImage">
								{(f) => (
									<f.RadioGroupField label="Base image" options={baseImageOptions(sandboxImages)} />
								)}
							</createNotebookForm.AppField>
						)}
						{canChooseComputeProfile && computeProfiles.length > 1 && (
							<createNotebookForm.AppField name="computeProfile">
								{(field) => (
									<field.RadioGroupField
										label="Compute"
										options={computeProfileOptions(computeProfiles)}
									/>
								)}
							</createNotebookForm.AppField>
						)}
						<div className="flex flex-col gap-1.5">
							<span className="text-xs font-medium text-muted-foreground">
								Start from a file <span className="font-normal">(optional)</span>
							</span>
							{uploadedFileName ? (
								<div className="flex items-center gap-2 rounded-md border border-input bg-muted/40 px-3 py-2 text-sm">
									<FileText className="size-4 shrink-0 text-muted-foreground" />
									<span className="truncate">{uploadedFileName}</span>
									<IconButton label="Remove file" onPress={clearUploadedFile} className="ml-auto">
										<X className="size-4" />
									</IconButton>
								</div>
							) : (
								<FileTrigger
									acceptedFileTypes={['.py']}
									onSelect={(files) => void handleFileSelect(files)}
								>
									<Button variant="default" size="sm">
										<Upload className="size-4" />
										Upload .py file
									</Button>
								</FileTrigger>
							)}
						</div>
					</>
				)}
			</FormDialog>

			{copyModal.target && (
				<CopyNotebookDialog
					onClose={copyModal.close}
					projectId={pid!}
					notebook={copyModal.target}
				/>
			)}

			{moveModal.target && (
				<MoveNotebookDialog
					key={moveModal.target.id}
					isOpen={moveModal.isOpen}
					onClose={moveModal.close}
					projectId={pid!}
					notebook={notebooks.find((item) => item.id === moveModal.target!.id) ?? moveModal.target}
				/>
			)}

			{tagsModal.target && (
				<EditNotebookTagsDialog
					isOpen={tagsModal.isOpen}
					onClose={tagsModal.close}
					projectId={pid!}
					notebook={tagsModal.target}
				/>
			)}

			{renameModal.target && (
				<RenameNotebookDialog
					isOpen={renameModal.isOpen}
					onClose={renameModal.close}
					projectId={pid!}
					notebook={renameModal.target}
				/>
			)}

			{baseImageModal.target && (
				<ChangeBaseImageDialog
					key={baseImageModal.target.id}
					isOpen={baseImageModal.isOpen}
					onClose={baseImageModal.close}
					projectId={pid!}
					notebook={baseImageModal.target}
				/>
			)}

			{computeProfileModal.target && (
				<ChangeComputeProfileDialog
					isOpen={computeProfileModal.isOpen}
					onClose={computeProfileModal.close}
					projectId={pid!}
					notebook={computeProfileModal.target}
					restartActions={{
						edit: computeEditSession
							? {
									label: computeLive?.app?.can?.stop ? 'Restart edit session' : 'Restart session',
									onRestart: () => handleComputeRestart(computeEditSession),
								}
							: undefined,
						app: computeAppSession
							? {
									label: 'Restart app',
									onRestart: () => handleComputeRestart(computeAppSession),
								}
							: undefined,
					}}
				/>
			)}

			{/* Mounted only while open so history is fetched on demand and selection resets. */}
			{historyModal.target && (
				<VersionHistoryDialog
					isOpen
					onClose={historyModal.close}
					projectId={pid!}
					notebook={historyModal.target}
					canRestore={canEdit}
				/>
			)}

			{canManage || canCreateWorkingBranch ? (
				<SyncedNotebookDialog
					canManage={canManage}
					isOpen={syncedCreateModal.isOpen}
					onClose={syncedCreateModal.close}
					projectId={pid!}
					onCreated={handleSyncedCreated}
				/>
			) : null}

			{syncSettings.target && (
				<SyncSettingsDialog
					isOpen={syncSettings.isOpen}
					onClose={syncSettings.close}
					projectId={pid!}
					notebookId={syncSettings.target.notebookId}
					title={syncSettings.target.title}
					syncUrl={syncUrl(pid!, syncSettings.target.notebookId)}
					canManage={canManage}
					canOperate={canEdit}
					initialToken={syncSettings.target.token}
				/>
			)}

			<ConfirmDialog
				isOpen={deleteModal.isOpen}
				onClose={deleteModal.close}
				title="Delete Notebook"
				description={`Are you sure you want to delete "${deleteModal.target?.title}"? This action cannot be undone.`}
				confirmLabel="Delete"
				pendingLabel="Deleting..."
				isPending={deleteNotebook.isPending}
				onConfirm={handleDelete}
			/>

			<ConfirmDialog
				isOpen={stopModal.isOpen}
				onClose={stopModal.close}
				title="Shut Down Kernel"
				description={`Shut down the running kernel for "${stopModal.target?.notebook.title}"? Saved work is preserved; the sandbox is stopped and can be started again later.`}
				confirmLabel="Shut Down"
				pendingLabel="Stopping..."
				isPending={stopSession.isPending}
				onConfirm={handleStop}
			/>

			<ConfirmDialog
				isOpen={appModal.isOpen}
				onClose={appModal.close}
				title={appModal.target?.action === 'restart' ? 'Restart App' : 'Stop App'}
				description={
					appModal.target?.action === 'restart'
						? `Restart this app sandbox for "${appModal.target.notebook.title}"? It will come back serving the latest saved version — anyone using it now will be disconnected and must reopen it.${sessionConnectionHint(appModal.target.session)}`
						: `Stop this app sandbox for "${appModal.target?.notebook.title}"? Anyone using it will be disconnected.${sessionConnectionHint(appModal.target?.session)}`
				}
				confirmLabel={appModal.target?.action === 'restart' ? 'Restart' : 'Stop App'}
				pendingLabel={appModal.target?.action === 'restart' ? 'Restarting...' : 'Stopping...'}
				isPending={stopAppSession.isPending || restartAppSession.isPending}
				onConfirm={handleAppAction}
			/>

			<FormDialog
				form={editProjectForm}
				isPending={updateProject.isPending}
				isOpen={editProjectModal.isOpen}
				onClose={editProjectModal.close}
				title="Edit Project"
				submitLabel="Save"
				pendingLabel="Saving..."
			>
				<editProjectForm.AppField name="name">
					{(f) => <f.TextField label="Project Name" placeholder="My Analysis" autoFocus />}
				</editProjectForm.AppField>
				<editProjectForm.AppField name="description">
					{(f) => <f.TextField label="Description" placeholder="Optional description" />}
				</editProjectForm.AppField>
				<editProjectForm.AppField name="tags">
					{() => <TagsField namespaces />}
				</editProjectForm.AppField>
			</FormDialog>

			{workspaceBrowser.isOpen && workspaceBrowser.target ? (
				<Suspense fallback={null}>
					<WorkspaceBrowserDialog
						isOpen
						onClose={workspaceBrowser.close}
						projectId={pid!}
						notebookId={workspaceBrowser.target.id}
						notebookTitle={workspaceBrowser.target.title}
					/>
				</Suspense>
			) : null}

			<FormConfirmDialog
				form={deleteProjectForm}
				isPending={deleteProject.isPending}
				isOpen={deleteProjectModal.isOpen}
				onClose={deleteProjectModal.close}
				title="Delete Project"
				description={`Are you sure you want to delete "${project.name}"? All notebooks in this project will be deleted. This action cannot be undone.`}
				confirmLabel="Delete"
				pendingLabel="Deleting..."
			>
				<deleteProjectForm.AppField name="confirmName">
					{(f) => (
						<f.TextField
							label={`Type "${project.name}" to confirm`}
							placeholder={project.name}
							autoFocus
						/>
					)}
				</deleteProjectForm.AppField>
			</FormConfirmDialog>
		</Page>
	);
}

export function Project() {
	return useProjectContent();
}
