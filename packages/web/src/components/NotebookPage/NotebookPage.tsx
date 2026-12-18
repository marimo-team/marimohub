import { asRecord } from '@marimo-hub/core/validation';
import { CHAT_NOTEBOOK_FRAME } from '@/lib/chatNotebookView';
import { ReportProblemAction } from '@/components/Support/ReportProblemDialog';
import { HelpMenu } from '@/components/Header/HelpMenu';
import { AnnouncementBanner } from '@/components/Shell/AnnouncementBanner';
import { hasNotebookPreviews } from '@/api/previews';
import { StartupProgress } from './StartupProgress';
import { PageTitle } from '@/components/ui/PageTitle';
import { useMemo, useState } from 'react';
import { NOTEBOOK_IFRAME_SANDBOX } from '@marimo-hub/notebook-bridge/host';
import { Link, useParams, useNavigate, useLocation } from 'react-router-dom';
import { AlertTriangle, AppWindow, ArrowLeft, Bot, Code2, Eye, FileCode2, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/Button';
import { Chip } from '@/components/ui/Chip';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { ApplicationTabs } from '@/components/ui/ApplicationTabs';
import { IconButton } from '@/components/ui/IconButton';
import type { NotebookDetail, Session } from '@/types';
import { IconLink } from '@/components/ui/IconLink';
import { UserLabel } from '@/components/ui/UserLabel';
import type { ApplicationTabItem } from '@/components/ui/ApplicationTabs';
import {
	useCapabilitiesQuery,
	useNotebookQuery,
	useProjectQuery,
	useEditorSessionQuery,
	useTakeoverEditorSession,
	useUserQuery,
	useUsersQuery,
} from '@/api/hooks';
import { useSurfaceActions } from '@/api/surfaces';
import { useNotebookSession } from '@/hooks/useNotebookSession';
import type { SessionEnded } from '@/hooks/useNotebookSession';
import { useDialogTarget } from '@/hooks/useDialogTarget';
import { useDisclosure } from '@/hooks/useDisclosure';
import {
	effectiveComputeProfile,
	hasSeparateAppProfiles,
	modeComputeProfile,
	modeComputeProfiles,
} from '@/components/Notebook/computeProfiles';
import { StaticNotebookView } from '@/components/NotebookPage/StaticNotebookView';
import { WorkingBranchActions } from '@/components/NotebookPage/WorkingBranchActions';
import { ChangeRequestActions } from '@/components/NotebookPage/ChangeRequestActions';
import { sessionConnectionHint, isSessionStale } from '@/lib/sessions';
import { useTheme } from '@/context/ThemeContext';
import { useNotebookFrameLocation } from '@/hooks/useNotebookFrameLocation';
import { canEditProject, canManageProject, canUseApps } from '@/lib/roles';
import { OpenMenu } from './OpenMenu';
import { NotebookMenu } from './NotebookMenu';
import { SessionControl } from './SessionControl';
import type { SecondarySurfaceFrame } from './OpenMenu';
import { ShareMenu } from './ShareMenu';
import { NotebookFrame } from './NotebookFrame';
import { lazyDialog } from '@/components/ui/lazyDialog';
import { ThumbnailDialog } from '@/components/Notebook/ThumbnailDialog';

const EditNotebookTagsDialog = lazyDialog(async () => {
	const module = await import('@/components/Notebook/EditNotebookTagsDialog');
	return { default: module.EditNotebookTagsDialog };
});

const RenameNotebookDialog = lazyDialog(async () => {
	const module = await import('@/components/Notebook/RenameNotebookDialog');
	return { default: module.RenameNotebookDialog };
});

const SURFACE_TAB_ICONS = {
	vscode: Code2,
	opencode: Bot,
};

/** Copy for the app page's terminal panel, keyed by how the session ended. */
function endedPanel(ended: SessionEnded): { title: string; message: string; canRestart: boolean } {
	// Access lost, not a stopped app: it is still serving everyone else, so
	// offering "Restart app" would only produce a 403.
	if (ended === 'access_lost') {
		return {
			title: 'Access ended',
			message: 'You no longer have access to this app.',
			canRestart: false,
		};
	}
	const stopped = (message: string) => ({ title: 'App stopped', message, canRestart: true });
	if (ended === 'terminated' || ended === 'terminating') return stopped('The app was stopped.');
	if (ended === 'expired') {
		return stopped('The app reached its session lifetime and was shut down.');
	}
	if (ended === 'failed') return stopped('The app crashed.');
	return stopped('The app is no longer running.');
}

function editorEndedPanel(ended: SessionEnded, endedBy?: string) {
	if (ended === 'takeover') {
		return {
			title: 'Editing was taken over',
			message: `${endedBy ?? 'Another editor'} took over editing; your work was saved and this sandbox was closed.`,
			canRestart: false,
		};
	}
	return {
		title: 'Editing session ended',
		message: 'This sandbox is no longer running.',
		canRestart: true,
	};
}

interface EditorNoticeProps {
	session: Session;
	source?: NotebookDetail['source'];
	canWriteWorkingBranch: boolean;
}

function studioSaveGuidance({ session, source, canWriteWorkingBranch }: EditorNoticeProps) {
	if (source?.type === 'git' && source.working_branch) {
		return canWriteWorkingBranch
			? 'Use Save to branch before stopping. Check that your Studio view files are included.'
			: 'Branch saving is unavailable. Export the notebook and Studio view files before stopping this editor.';
	}
	if (source?.type === 'git') {
		return 'Commit and push the notebook and Studio view files before stopping this editor.';
	}
	if (
		source?.versioned_paths?.length &&
		(session.persistence_mode === 'workspace' || session.persistence_mode === 'source')
	) {
		return `Hub saves ${source.versioned_paths.map((root) => `${root}/`).join(', ')} with notebook versions. Check that your Studio view folder is included.`;
	}
	if (session.persistence_mode === 'workspace') {
		return 'Hub tries to save Studio view files at stop, subject to workspace limits. Notebook versions exclude them.';
	}
	if (session.persistence_mode === 'source') {
		return 'Studio view files are temporary. Export them before stopping, then choose Browse files → Versioned folders for future saves.';
	}
	return 'Export Studio view files before stopping this editor.';
}

function EditorNotice({ label, message }: { label: string; message: string }) {
	const [dismissed, setDismissed] = useState(false);
	if (dismissed) return null;
	return (
		<output className="flex items-center gap-1.5 border-b bg-amber-500/10 px-3 py-1 text-xs">
			<AlertTriangle className="size-3.5 shrink-0 text-amber-600 dark:text-amber-500" />
			<span>{message}</span>
			<IconButton label={label} onPress={() => setDismissed(true)} className="ml-auto">
				<X className="size-3.5" />
			</IconButton>
		</output>
	);
}

function EditorNotices(props: EditorNoticeProps) {
	const { session } = props;
	return (
		<>
			{session.persistence_mode === 'source' && (
				<EditorNotice
					label="Dismiss source mode notice"
					message="Source mode saves only the entry notebook and pyproject.toml. Download other files like src/helpers.py before stopping."
				/>
			)}
			{session.integrations?.some(({ kind }) => kind === 'marimo_studio') && (
				<EditorNotice
					label="Dismiss Studio notice"
					message={`${studioSaveGuidance(props)} External edits reload automatically and can replace unsaved changes.`}
				/>
			)}
		</>
	);
}

function activityWarning(name: string, state: 'active' | 'idle' | 'unknown' | 'starting'): string {
	if (state === 'active') return `${name} has an active connection.`;
	if (state === 'idle') return `${name} had no connections at the latest check.`;
	if (state === 'starting') return `${name}'s sandbox is still starting.`;
	return `${name}'s connection could not be checked. They may still be active.`;
}

interface NotebookPageProps {
	variant?: 'edit' | 'app';
	target?: { projectId: string; notebookId: string; title?: string };
}

function useNotebookPageModel({ variant = 'edit', target }: NotebookPageProps) {
	const params = useParams<{ pid: string; nid: string }>();
	const pid = target?.projectId ?? params.pid;
	const nid = target?.notebookId ?? params.nid;
	const navigate = useNavigate();
	const location = useLocation();
	const isApp = variant === 'app';

	const locationTitle = asRecord(location.state)?.title;
	const notebookTitle =
		(typeof locationTitle === 'string' ? locationTitle : undefined) ?? target?.title ?? 'Notebook';
	const tagsModal = useDisclosure();
	const renameModal = useDisclosure();
	const thumbnailModal = useDisclosure();
	// Stop/Restart disconnect everyone using the shared app, so both confirm first.
	const confirmAppAction = useDialogTarget<'stop' | 'restart'>();
	// Restarting a git-synced editor discards its sandbox scratch state, so confirm.
	const confirmEditRestart = useDisclosure();
	const confirmEditStop = useDisclosure();
	const confirmTakeover = useDisclosure();
	const [editIntent, setEditIntent] = useState<'temporary' | undefined>();
	const [secondaryFrames, setSecondaryFrames] = useState<readonly SecondarySurfaceFrame[]>([]);
	const [selectedApplicationKey, setSelectedApplicationKey] = useState('notebook');
	const [splitApplicationKey, setSplitApplicationKey] = useState<string | null>(null);

	// The viewer branch (server-enforced regardless): editors get a session as
	// always; a viewer gets an edit kernel only when the deployment's evaluated
	// admission row (`capabilities.viewer_session_modes`) grants `edit`, and the
	// static snapshot view otherwise. The session auto-start is held until the
	// branch is decided so a viewer never fires a doomed request; a failed
	// capabilities probe (or version skew with an older API) falls back to the
	// grant-nothing row — the server default — never an infinite spinner. The
	// app page skips the branch entirely — the server admits viewers per its
	// row, and a disallowed viewer's create lands on the error panel (403, no
	// retry loop).
	const { data: project } = useProjectQuery(pid!);
	const { data: capabilities, isError: capabilitiesError } = useCapabilitiesQuery();
	const isViewer = project.your_role === 'viewer';
	const viewerGrants = capabilities
		? (capabilities.viewer_session_modes ?? [])
		: capabilitiesError
			? []
			: undefined;
	const viewerHasEditKernel = !!viewerGrants?.includes('edit');
	const staticView = !isApp && isViewer && viewerGrants !== undefined && !viewerHasEditKernel;
	const resolvingMode = !isApp && isViewer && viewerGrants === undefined;
	const userQuery = useUserQuery();
	const me = userQuery.data;
	const currentUserId = me?.id;
	const chatEditorUser =
		!isApp && !isViewer && window.parent !== window && window.name === CHAT_NOTEBOOK_FRAME
			? currentUserId
			: undefined;
	const capabilitiesResolved = capabilities !== undefined || capabilitiesError;
	const configuredEditorSharing = capabilities?.editor_sandbox_sharing ?? 'shared';
	const needsEditorState =
		!isApp && !isViewer && capabilitiesResolved && configuredEditorSharing === 'exclusive';
	const editorStateQuery = useEditorSessionQuery(pid!, nid!, needsEditorState, currentUserId);
	const editorState = editorStateQuery.data;
	const otherOwner =
		needsEditorState &&
		currentUserId !== undefined &&
		editorState?.holder?.user_id !== undefined &&
		editorState.holder.user_id !== currentUserId;
	const showEditorChoice = otherOwner && editIntent !== 'temporary';
	const editorDecisionReady =
		isApp ||
		isViewer ||
		(capabilitiesResolved &&
			(!needsEditorState ||
				(editorStateQuery.isSuccess && (!editorState?.holder || currentUserId !== undefined))));
	const editorStateFailed = needsEditorState && editorStateQuery.isError;
	const identityStateFailed =
		needsEditorState && editorStateQuery.isSuccess && !!editorState?.holder && userQuery.isError;
	const takeover = useTakeoverEditorSession(pid!, nid!);
	const surfaceActions = useSurfaceActions(pid!, nid!);

	const {
		acknowledgeWorkingBranchSave,
		session,
		diagnosticSession,
		startup,
		error,
		isProvisioning,
		isRecoveringStop,
		isRunning,
		sandboxUrl,
		showsSavedNotebook,
		dismissSavedNotebook,
		ended,
		endedByUserId,
		start,
		startPersistent,
		startWithDefault,
		defaultRetryAttempted,
		stop,
		restart,
	} = useNotebookSession(pid!, nid!, {
		enabled:
			(isApp || !isViewer || viewerHasEditKernel) &&
			editorDecisionReady &&
			(!showEditorChoice || editIntent === 'temporary'),
		mode: isApp ? 'app' : 'edit',
		editIntent,
		startupTimeoutSeconds: capabilities?.sandbox_startup_timeout_seconds,
		marimoAssetUrl: capabilities?.marimo_asset_url,
		appHeartbeatIntervalSeconds: capabilities?.app_pool?.heartbeat_interval_seconds,
	});

	const { theme } = useTheme();
	const { iframeSrc, frameKey, latestSrc, onQuery } = useNotebookFrameLocation(
		sandboxUrl,
		theme,
		isApp,
	);

	const { data: notebook } = useNotebookQuery(pid!, nid!, {
		refetchIntervalMs: isApp ? undefined : (n) => (n?.source.type === 'git' ? 30_000 : undefined),
	});
	const author = notebook?.meta.author;
	// Prefer the canonical title once detail loads, so a rename reflects immediately.
	const title = notebook?.meta.title ?? notebookTitle;
	const holderId = editorState?.holder?.user_id;
	const { data: users } = useUsersQuery([author, holderId, endedByUserId ?? undefined]);
	const holderName = holderId
		? (users?.[holderId]?.name ?? users?.[holderId]?.email ?? holderId)
		: '';

	const endedByName = endedByUserId
		? (users?.[endedByUserId]?.name ?? users?.[endedByUserId]?.email ?? endedByUserId)
		: undefined;

	const editActive = isApp && session?.edit_active !== false;
	// Suppressed while a LOCAL notebook is being edited — the snapshotter keeps
	// moving its head. A synced head moves only when a push lands, so an open
	// editor is no reason to hide the banner there.
	const suppressForLocalEdit = editActive && notebook?.source.type !== 'git';
	const appStale =
		isApp && !!session && !suppressForLocalEdit && isSessionStale(session, session.head_version_id);
	// No `editActive` suppression here: a synced head moves only when a push
	// lands, never from typing in the editor.
	const editStale =
		!isApp &&
		!!session &&
		notebook?.source.type === 'git' &&
		isSessionStale(session, notebook.source.current_version_id);
	// A viewer deep-linking to /app gets a plain 403 panel; retrying can only
	// fail again, so the button is dropped (no retry loop, manual or otherwise).
	const showRetry = error?.code !== 'FORBIDDEN';
	const terminal =
		ended && !isProvisioning
			? isApp
				? endedPanel(ended)
				: editorEndedPanel(ended, endedByName)
			: null;
	const computeProfiles = modeComputeProfiles(capabilities, isApp ? 'app' : 'edit');
	const computeOverrideApplies =
		capabilities?.compute_profile_override === 'editors' && (!isViewer || isApp);
	const storedComputeProfile = modeComputeProfile(
		notebook?.meta,
		isApp ? 'app' : 'edit',
		hasSeparateAppProfiles(capabilities),
	);
	const selectedComputeProfile = effectiveComputeProfile(
		computeProfiles,
		storedComputeProfile,
		computeOverrideApplies,
	);
	const canRetryWithDefault =
		!isApp &&
		!!selectedComputeProfile &&
		selectedComputeProfile.name !== computeProfiles[0]?.name &&
		!session &&
		showRetry &&
		!defaultRetryAttempted;
	const showProfileSizeHint =
		!!selectedComputeProfile &&
		computeProfiles.length > 0 &&
		error?.kind === 'startup' &&
		error.generic === true;
	const activeSecondaryFrames = useMemo(
		() => secondaryFrames.filter((frame) => frame.sessionId === session?.session_id),
		[secondaryFrames, session?.session_id],
	);
	const applicationTabs = useMemo<ApplicationTabItem[]>(
		() => [
			{
				id: 'notebook',
				label: 'Notebook',
				icon: <FileCode2 />,
				panel: (
					<NotebookFrame
						chatEditorUser={chatEditorUser}
						key={frameKey}
						src={iframeSrc}
						retrySrc={latestSrc}
						sandboxUrl={sandboxUrl}
						onQuery={onQuery}
						onUnusableDocument={showsSavedNotebook ? dismissSavedNotebook : undefined}
						title={title}
					/>
				),
				...(latestSrc ? { browserUrl: latestSrc } : {}),
			},
			...activeSecondaryFrames.map((frame) => {
				const SurfaceIcon = SURFACE_TAB_ICONS[frame.surfaceId];
				return {
					id: frame.surfaceId,
					label: frame.label,
					icon: <SurfaceIcon />,
					panel: (
						<iframe
							className="size-full border-0"
							src={frame.url}
							sandbox={NOTEBOOK_IFRAME_SANDBOX}
							allow="clipboard-read; clipboard-write"
							title={`${title} in ${frame.label}`}
						/>
					),
					browserUrl: frame.url,
					close: {
						title: `Stop ${frame.label}?`,
						description: `Stop ${frame.label} and close its tab? Unsaved editor state may be lost.`,
						confirmLabel: `Stop ${frame.label}`,
						pendingLabel: `Stopping ${frame.label}...`,
					},
				};
			}),
		],
		[
			chatEditorUser,
			activeSecondaryFrames,
			iframeSrc,
			frameKey,
			latestSrc,
			sandboxUrl,
			showsSavedNotebook,
			dismissSavedNotebook,
			onQuery,
			title,
		],
	);

	const backToProject = () => {
		void navigate(`/projects/${pid}`);
	};

	// NOTE: leaving the page (back/close) deliberately does NOT destroy the session —
	// the kernel keeps running so re-opening the notebook RESUMES it (the create-session
	// route returns the live session instead of provisioning a new sandbox). Heartbeats
	// stop when the page unmounts, so an abandoned session is reaped by the server's
	// heartbeat-TTL reaper. For the shared app this matters doubly: other people may
	// still be using it. Tearing down happens only on explicit Stop.
	const handleStop = async () => {
		if (await stop()) backToProject();
	};
	const openSecondaryFrame = (frame: SecondarySurfaceFrame) => {
		setSecondaryFrames((current) => {
			const index = current.findIndex(
				(candidate) =>
					candidate.sessionId === frame.sessionId && candidate.surfaceId === frame.surfaceId,
			);
			if (index === -1) return [...current, frame];
			if (current[index]?.url === frame.url && current[index]?.embed === frame.embed)
				return current;
			return current.map((candidate, candidateIndex) =>
				candidateIndex === index ? frame : candidate,
			);
		});
		if (frame.embed === 'iframe') {
			setSelectedApplicationKey('notebook');
			setSplitApplicationKey(frame.surfaceId);
		} else {
			setSelectedApplicationKey(frame.surfaceId);
			setSplitApplicationKey(null);
		}
	};
	const closeSecondaryFrame = (
		surfaceId: SecondarySurfaceFrame['surfaceId'],
		sessionId: string,
	) => {
		setSecondaryFrames((current) =>
			current.filter((frame) => frame.sessionId !== sessionId || frame.surfaceId !== surfaceId),
		);
		setSelectedApplicationKey((current) => (current === surfaceId ? 'notebook' : current));
		setSplitApplicationKey((current) => (current === surfaceId ? null : current));
	};
	const stopApplicationTab = async (tab: ApplicationTabItem) => {
		const frame = activeSecondaryFrames.find((candidate) => candidate.surfaceId === tab.id);
		if (!frame) return;
		await surfaceActions.stop.mutateAsync({
			surfaceId: frame.surfaceId,
			sessionId: frame.sessionId,
		});
		closeSecondaryFrame(frame.surfaceId, frame.sessionId);
	};
	const takeOver = () => {
		const holder = editorState?.holder;
		if (!holder || !editorState.can_take_over) return;
		takeover.mutate(
			{
				takeover_id: crypto.randomUUID(),
				expected_holder_session_id: holder.session_id,
				expected_activity: holder.activity.state,
				acknowledge_disruption: true,
			},
			{
				onSuccess: () => {
					confirmTakeover.close();
					setEditIntent(undefined);
					startPersistent();
				},
				onError: () => {
					confirmTakeover.close();
					void editorStateQuery.refetch();
				},
			},
		);
	};
	const sharedPersistentEditor =
		!isApp && session?.editor_sandbox_sharing === 'shared' && !session.ephemeral;
	const showEditorStateFailure = editorStateFailed && !session && !showEditorChoice;
	const showIdentityStateFailure =
		identityStateFailed && !session && !showEditorChoice && !showEditorStateFailure;
	const sourceProvider = notebook?.source.type === 'git' ? notebook.source.provider : null;
	const canOpenChangeRequest =
		!isApp &&
		isRunning &&
		!!session &&
		!session.ephemeral &&
		!!sourceProvider &&
		(capabilities?.source_control?.change_request_providers.includes(sourceProvider) ?? false) &&
		canManageProject(project.your_role);
	const canRunApp = canUseApps(project.your_role, capabilities);
	return {
		acknowledgeWorkingBranchSave,
		appStale,
		applicationTabs,
		author,
		backToProject,
		canManageLinks: canManageProject(project.your_role),
		linkRole: project.your_role ?? undefined,
		canEditThumbnail: project.your_role !== null && !isViewer,
		canOpenChangeRequest,
		canRunApp,
		canRetryWithDefault,
		capabilities,
		closeSecondaryFrame,
		computeOverrideApplies,
		computeProfiles,
		storedComputeProfile,
		confirmAppAction,
		confirmEditRestart,
		confirmEditStop,
		confirmTakeover,
		editStale,
		editorDecisionReady,
		editorState,
		editorStateQuery,
		ended,
		error,
		handleStop,
		holderName,
		iframeSrc,
		frameKey,
		latestSrc,
		sandboxUrl,
		onQuery,
		isApp,
		isProvisioning,
		isRecoveringStop,
		isRunning,
		showsSavedNotebook,
		isViewer,
		nid,
		notebook,
		openSecondaryFrame,
		pid,
		renameModal,
		tagsModal,
		thumbnailModal,
		resolvingMode,
		restart,
		selectedApplicationKey,
		selectedComputeProfile,
		session,
		diagnosticSession,
		startup,
		setEditIntent,
		setSelectedApplicationKey,
		setSplitApplicationKey,
		sharedPersistentEditor,
		showEditorChoice,
		showEditorStateFailure,
		showIdentityStateFailure,
		showProfileSizeHint,
		showRetry,
		sourceProvider,
		splitApplicationKey,
		start,
		startWithDefault,
		staticView,
		stopApplicationTab,
		surfaceActions,
		takeOver,
		takeover,
		terminal,
		title,
		userQuery,
		users,
	};
}

export function NotebookPage(props: NotebookPageProps) {
	const params = useParams();
	const pid = props.target?.projectId ?? params.pid;
	const nid = props.target?.notebookId ?? params.nid;
	return <NotebookPageContent key={`${pid}/${nid}/${props.variant ?? 'edit'}`} {...props} />;
}

function NotebookPageContent(props: NotebookPageProps) {
	return renderNotebookPage(useNotebookPageModel(props));
}

function renderNotebookPage(model: ReturnType<typeof useNotebookPageModel>) {
	const {
		appStale,
		applicationTabs,
		author,
		backToProject,
		canManageLinks,
		canEditThumbnail,
		canOpenChangeRequest,
		canRunApp,
		canRetryWithDefault,
		capabilities,
		closeSecondaryFrame,
		computeOverrideApplies,
		computeProfiles,
		storedComputeProfile,
		confirmAppAction,
		confirmEditRestart,
		confirmEditStop,
		confirmTakeover,
		editStale,
		editorDecisionReady,
		editorState,
		editorStateQuery,
		ended,
		error,
		handleStop,
		holderName,
		iframeSrc,
		frameKey,
		latestSrc,
		sandboxUrl,
		onQuery,
		isApp,
		isProvisioning,
		isRecoveringStop,
		isRunning,
		showsSavedNotebook,
		isViewer,
		nid,
		notebook,
		openSecondaryFrame,
		pid,
		renameModal,
		tagsModal,
		thumbnailModal,
		resolvingMode,
		restart,
		selectedApplicationKey,
		selectedComputeProfile,
		session,
		diagnosticSession,
		startup,
		setEditIntent,
		setSelectedApplicationKey,
		setSplitApplicationKey,
		sharedPersistentEditor,
		showEditorChoice,
		showEditorStateFailure,
		showIdentityStateFailure,
		showProfileSizeHint,
		showRetry,
		sourceProvider,
		splitApplicationKey,
		start,
		startWithDefault,
		staticView,
		stopApplicationTab,
		surfaceActions,
		takeOver,
		takeover,
		terminal,
		title,
		userQuery,
		users,
	} = model;
	const workingBranch = notebook?.source.type === 'git' && !!notebook.source.working_branch;
	const canEditNotebook = !isApp && canEditProject(model.linkRole ?? null);
	const canWriteWorkingBranch =
		canEditNotebook &&
		!!sourceProvider &&
		!!capabilities?.source_control?.working_branch_providers?.includes(sourceProvider);
	const canReviewPublishRequest = workingBranch ? canWriteWorkingBranch : canOpenChangeRequest;
	const supportSession = session
		? { id: session.session_id, project_id: session.project_id, notebook_id: nid! }
		: undefined;
	const supportAction = <ReportProblemAction error={error?.message} session={supportSession} />;
	return (
		<div className="flex h-dvh flex-col">
			<PageTitle>{title}</PageTitle>
			<header className="flex shrink-0 flex-wrap items-center gap-2 border-b bg-background px-3 py-1.5">
				<div className="flex min-w-0 flex-1 items-center gap-1 max-md:min-w-32">
					<IconLink
						to={`/projects/${pid}`}
						label="Back to project"
						tooltip="Back to project"
						className="shrink-0 max-md:size-11"
					>
						<ArrowLeft className="size-4" />
					</IconLink>
					<NotebookMenu
						projectId={pid!}
						notebookId={nid!}
						title={title}
						author={
							author ? (
								<UserLabel user={users?.[author]} fallbackId={author} className="max-w-[12rem]" />
							) : undefined
						}
						gitSource={!isApp && notebook?.source.type === 'git' ? notebook.source : undefined}
						canSync={!isViewer}
						showJobs={!isApp && !!capabilities?.jobs?.available}
						showPreviews={notebook?.source.type === 'git' && hasNotebookPreviews(capabilities)}
						onRename={!isApp && !isViewer ? renameModal.open : undefined}
						onEditTags={canEditNotebook && notebook ? tagsModal.open : undefined}
						onEditThumbnail={canEditThumbnail ? thumbnailModal.open : undefined}
					/>
					{isApp && (
						<Chip>
							<AppWindow className="size-3" />
							App
						</Chip>
					)}
				</div>
				<div className="ml-auto flex flex-wrap items-center justify-end gap-2 max-md:gap-1">
					{session?.pending_publish_request_id && canReviewPublishRequest && (
						<Link
							className="text-sm underline"
							to={`/projects/${pid}/notebooks/${nid}/sessions/${session.session_id}/publish/${session.pending_publish_request_id}`}
						>
							Review pull request
						</Link>
					)}
					<HelpMenu linkRole={model.linkRole} session={supportSession} />
					{workingBranch ? (
						<WorkingBranchActions
							onSaved={model.acknowledgeWorkingBranchSave}
							canManage={canManageLinks}
							userId={userQuery.data?.id}
							projectId={pid!}
							notebookId={nid!}
							sessionId={
								session?.status === 'running' && !session.ephemeral && !isApp
									? session.session_id
									: undefined
							}
							canWrite={canWriteWorkingBranch}
						/>
					) : (
						<ChangeRequestActions
							projectId={pid!}
							notebookId={nid!}
							sessionId={session?.session_id}
							notebookTitle={title}
							provider={sourceProvider}
							canPublish={canOpenChangeRequest}
						/>
					)}
					{!staticView && (
						<SessionControl
							session={session}
							profiles={computeProfiles}
							selectedProfileName={selectedComputeProfile?.name}
							storedName={storedComputeProfile}
							allowOverride={computeOverrideApplies}
							isProvisioning={isProvisioning}
							isRecoveringStop={isRecoveringStop}
							error={error?.message}
							hint={
								isViewer && !isApp
									? 'Shared views run on default compute'
									: !computeOverrideApplies && computeProfiles.length > 1
										? 'Managed by your operator'
										: undefined
							}
							onStop={
								isApp
									? () => confirmAppAction.open('stop')
									: sharedPersistentEditor
										? confirmEditStop.open
										: handleStop
							}
							onRestart={isApp ? () => confirmAppAction.open('restart') : undefined}
						/>
					)}
					<OpenMenu
						projectId={pid!}
						notebookId={nid!}
						title={title}
						canRunApp={!isApp && canRunApp}
						actions={surfaceActions}
						session={session ?? diagnosticSession}
						capabilities={capabilities}
						notebook={notebook}
						isApp={isApp}
						onOpenFrame={openSecondaryFrame}
						onCloseFrame={closeSecondaryFrame}
					/>
					<ShareMenu
						projectId={pid!}
						notebookId={nid!}
						canManageLinks={canManageLinks}
						isApp={isApp}
					/>
				</div>
			</header>
			<AnnouncementBanner />
			<ThumbnailDialog
				projectId={pid!}
				notebookId={nid!}
				isOpen={thumbnailModal.isOpen}
				onClose={thumbnailModal.close}
			/>

			{staticView && (
				<StaticNotebookView
					projectId={pid!}
					notebookId={nid!}
					title={title}
					canRunApp={canRunApp}
				/>
			)}

			{showEditorChoice && editorState?.holder && (
				<div className="flex flex-1 flex-col items-center justify-center gap-4 p-6 text-center">
					<AlertTriangle className="size-8 text-amber-600" />
					<div className="flex max-w-lg flex-col gap-1">
						<p className="text-sm font-medium">{holderName} owns the saved editing session</p>
						<p className="text-sm text-muted-foreground">
							{activityWarning(holderName, editorState.holder.activity.state)}{' '}
							{editorState.can_take_over
								? 'Open an isolated temporary sandbox, or take over after saving and closing theirs.'
								: 'An editing transfer is already in progress. You can use an isolated temporary sandbox while it finishes.'}
						</p>
					</div>
					<div className="flex gap-2">
						<Button variant="default" onPress={() => setEditIntent('temporary')}>
							Open temporary sandbox
						</Button>
						<Button
							variant="primary"
							isDisabled={!editorState.can_take_over}
							onPress={confirmTakeover.open}
						>
							{editorState.can_take_over ? 'Take over editing' : 'Takeover in progress'}
						</Button>
					</div>
				</div>
			)}

			{showEditorStateFailure && (
				<div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
					<AlertTriangle className="size-8 text-destructive" />
					<p className="max-w-md text-sm text-destructive">
						Unable to check who owns the editor sandbox.
					</p>
					<div className="flex gap-2">
						<Button
							variant="primary"
							isDisabled={editorStateQuery.isFetching}
							onPress={() => void editorStateQuery.refetch()}
						>
							{editorStateQuery.isFetching ? 'Checking...' : 'Retry'}
						</Button>
						<Button variant="ghost" onPress={backToProject}>
							Back
						</Button>
					</div>
					{supportAction}
				</div>
			)}

			{showIdentityStateFailure && (
				<div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
					<AlertTriangle className="size-8 text-destructive" />
					<p className="max-w-md text-sm text-destructive">
						Unable to confirm whether you own the editor sandbox.
					</p>
					<div className="flex gap-2">
						<Button
							variant="primary"
							isDisabled={userQuery.isFetching}
							onPress={() => void userQuery.refetch()}
						>
							{userQuery.isFetching ? 'Checking...' : 'Retry'}
						</Button>
						<Button variant="ghost" onPress={backToProject}>
							Back
						</Button>
					</div>
					{supportAction}
				</div>
			)}

			{(isProvisioning ||
				(!session && (resolvingMode || (!isApp && !isViewer && !editorDecisionReady)))) &&
				!showsSavedNotebook &&
				!showEditorStateFailure &&
				!showIdentityStateFailure &&
				!showEditorChoice && (
					// Revealed after a short wait: a start that shows the saved notebook or reuses a
					// running session replaces this panel at once, and it must not flash first.
					<div className="flex flex-1 animate-in flex-col items-center justify-center gap-3 p-6 text-sm text-muted-foreground delay-300 fill-mode-backwards fade-in">
						{startup && !isApp && !resolvingMode ? (
							<StartupProgress progress={startup} />
						) : (
							<>
								<div
									className={cn(
										'size-8 rounded-full border-[3px] border-border border-t-primary',
										'animate-spin',
									)}
								/>
								<output>
									{isRecoveringStop
										? 'Recovering editor session…'
										: resolvingMode
											? 'Loading...'
											: isApp
												? 'Starting app...'
												: 'Starting sandbox...'}
								</output>
							</>
						)}
					</div>
				)}

			{/* One subtree for both states keeps the frame mounted when the sandbox becomes ready. */}
			{(isRunning || showsSavedNotebook) && (
				<>
					{!isApp && isRunning && session && !session.ephemeral && (
						<EditorNotices
							key={session.session_id}
							session={session}
							source={notebook?.source}
							canWriteWorkingBranch={canWriteWorkingBranch}
						/>
					)}
					{session?.ephemeral && (
						<div className="flex items-center gap-1.5 border-b bg-muted/50 px-3 py-1.5 text-xs text-muted-foreground">
							<Eye className="size-3.5 shrink-0" />
							<span>
								{isViewer
									? "You're a viewer on this project — this session is temporary and your changes won't be saved."
									: `Temporary sandbox — ${holderName || 'another editor'} owns saved editing. This sandbox is isolated and its changes won't be saved. Taking over will discard this temporary work.`}
							</span>
							{!isViewer && editorState?.holder && editorState.can_take_over && (
								<Button
									variant="unstyled"
									className="ml-auto text-xs underline"
									onPress={confirmTakeover.open}
								>
									Take over editing
								</Button>
							)}
						</div>
					)}
					{appStale && (
						<div
							aria-live="polite"
							className="flex items-center gap-1.5 border-b bg-amber-500/10 px-3 py-1.5 text-xs text-muted-foreground"
						>
							<AlertTriangle className="size-3.5 shrink-0 text-amber-600 dark:text-amber-500" />
							<span>
								This sandbox serves an older version. New browser sessions receive the latest
								version.
							</span>
						</div>
					)}
					{editStale && (
						<div
							aria-live="polite"
							className="flex items-center gap-1.5 border-b bg-amber-500/10 px-3 py-1.5 text-xs text-muted-foreground"
						>
							<AlertTriangle className="size-3.5 shrink-0 text-amber-600 dark:text-amber-500" />
							<span>
								This notebook was updated in its git repository since this session started —
								you&apos;re viewing an older version.
							</span>
							{session?.can?.stop && (
								<Button
									variant="unstyled"
									className="ml-1 shrink-0 rounded text-xs font-medium text-primary underline-offset-2 hover:underline"
									onPress={confirmEditRestart.open}
								>
									Restart to update
								</Button>
							)}
						</div>
					)}
					<div
						className={cn('flex-1 overflow-hidden', takeover.isPending && 'pointer-events-none')}
						aria-hidden={takeover.isPending || undefined}
					>
						{isApp ? (
							<NotebookFrame
								key={frameKey}
								src={iframeSrc}
								retrySrc={latestSrc}
								sandboxUrl={sandboxUrl}
								onQuery={onQuery}
								title={title}
							/>
						) : (
							<ApplicationTabs
								ariaLabel="Notebook applications"
								tabs={applicationTabs}
								selectedKey={selectedApplicationKey}
								onSelectionChange={setSelectedApplicationKey}
								splitKey={splitApplicationKey}
								onSplitKeyChange={setSplitApplicationKey}
								onClose={stopApplicationTab}
								hideTabListWhenSingle
								className="size-full"
							/>
						)}
					</div>
				</>
			)}

			{/* The session ended underneath an open app page (stopped by another
			    editor, lifetime expiry, crash, the notebook was deleted, or this
			    caller's access was revoked). A deliberate terminal panel — never an
			    error-toast loop, never an auto-restart (a restart would surprise
			    whoever stopped it). */}
			{terminal && (
				<div
					aria-live="polite"
					className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center"
				>
					<AppWindow className="size-8 text-muted-foreground" />
					<div className="flex flex-col gap-1">
						<p className="text-sm font-medium">{terminal.title}</p>
						<p className="max-w-md text-sm text-muted-foreground">{terminal.message}</p>
					</div>
					<div className="flex gap-2">
						{terminal.canRestart && (
							<Button variant="primary" onPress={start}>
								{isApp ? 'Restart app' : 'Start editing'}
							</Button>
						)}
						<Button variant="ghost" onPress={backToProject}>
							Back
						</Button>
					</div>
					{supportAction}
				</div>
			)}

			{error && !ended && (
				<div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
					<p className="max-w-md text-sm text-destructive">{error.message}</p>
					{error.code === 'EDIT_SESSION_RETIRING' && (
						<p className="max-w-md text-sm text-muted-foreground">
							Wait for cleanup to finish, then select Retry to start editing.
						</p>
					)}
					{showProfileSizeHint && (
						<p className="max-w-md text-xs text-muted-foreground">
							This notebook uses profile {selectedComputeProfile?.name} — a larger profile may be
							needed.
						</p>
					)}
					<div className="flex gap-2">
						{canRetryWithDefault && (
							<Button variant="primary" onPress={startWithDefault}>
								Retry with Default
							</Button>
						)}
						{showRetry && (
							<Button variant={canRetryWithDefault ? 'default' : 'primary'} onPress={start}>
								Retry
							</Button>
						)}
						<Button variant="ghost" onPress={backToProject}>
							Back
						</Button>
					</div>
					{supportAction}
				</div>
			)}

			{canEditNotebook && notebook && (
				<EditNotebookTagsDialog
					isOpen={tagsModal.isOpen}
					onClose={tagsModal.close}
					projectId={pid!}
					notebook={notebook.meta}
				/>
			)}

			{!isApp && (
				<RenameNotebookDialog
					isOpen={renameModal.isOpen}
					onClose={renameModal.close}
					projectId={pid!}
					notebook={{ id: nid!, title }}
				/>
			)}

			{!isApp && (
				<ConfirmDialog
					isOpen={confirmEditRestart.isOpen}
					onClose={confirmEditRestart.close}
					title={sharedPersistentEditor ? 'Restart Shared Sandbox' : 'Restart Session'}
					description={`Restart the session for "${title}" to load the latest synced version? ${notebook?.source.type === 'git' && notebook.source.working_branch ? 'Edits not saved to the working branch or exported will be lost.' : "Changes made in this sandbox aren't synced back and will be lost."}${
						sharedPersistentEditor
							? ` All connected editors will be disconnected.${sessionConnectionHint(session ?? undefined)}`
							: ''
					}`}
					confirmLabel="Restart"
					onConfirm={() => {
						confirmEditRestart.close();
						restart();
					}}
				/>
			)}

			{!isApp && (
				<ConfirmDialog
					isOpen={confirmEditStop.isOpen}
					onClose={confirmEditStop.close}
					title="Stop Shared Sandbox"
					description={`Stop the shared sandbox for "${title}"? All connected editors will be disconnected.${notebook?.source.type === 'git' && notebook.source.working_branch ? ' Edits not saved to the working branch or exported will be lost.' : ''}${sessionConnectionHint(session ?? undefined)}`}
					confirmLabel="Stop Sandbox"
					onConfirm={() => {
						confirmEditStop.close();
						void handleStop();
					}}
				/>
			)}

			{!isApp && editorState?.holder && editorState.can_take_over && (
				<ConfirmDialog
					isOpen={confirmTakeover.isOpen}
					onClose={takeover.isPending ? () => {} : confirmTakeover.close}
					title="Take Over Editing"
					description={`${activityWarning(holderName, editorState.holder.activity.state)} Their work will be saved, their sandbox will close, and connected users will be disconnected. Any work in your temporary sandbox will be discarded.`}
					confirmLabel="Take Over"
					pendingLabel="Saving and taking over..."
					isPending={takeover.isPending}
					onConfirm={takeOver}
				/>
			)}

			{isApp && (
				<ConfirmDialog
					isOpen={confirmAppAction.isOpen}
					onClose={confirmAppAction.close}
					title={confirmAppAction.target === 'restart' ? 'Restart App' : 'Stop App'}
					description={
						confirmAppAction.target === 'restart'
							? `Restart this app sandbox for "${title}"? It will come back serving the latest saved version — anyone using it now will be disconnected and must reopen it.${sessionConnectionHint(session ?? undefined)}`
							: `Stop this app sandbox for "${title}"? Anyone using it will be disconnected.${sessionConnectionHint(session ?? undefined)}`
					}
					confirmLabel={confirmAppAction.target === 'restart' ? 'Restart' : 'Stop App'}
					onConfirm={() => {
						const action = confirmAppAction.target;
						confirmAppAction.close();
						if (action === 'restart') restart();
						else void handleStop();
					}}
				/>
			)}
		</div>
	);
}
