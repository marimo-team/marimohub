import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useBeforeUnload, useBlocker, useNavigate, useParams } from 'react-router-dom';
import { createBrowserRuntime } from '@marimo-hub/notebook-bridge/browser-host';
import type {
	BrowserRuntimeHandle,
	BrowserRuntimeState,
} from '@marimo-hub/notebook-bridge/browser-host';
import { capabilitiesQueryOptions } from '@/api/hooks';
import { useInvalidate } from '@/api/mutation';
import { loadBrowserSource, saveBrowserSource, saveBrowserWorkspace } from '@/api/browserRuntime';
import { JobFormDialog } from '@/components/Jobs/JobFormDialog';
import { useDisclosure } from '@/hooks/useDisclosure';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { Button } from '@/components/ui/Button';
import { PageTitle } from '@/components/ui/PageTitle';
import { notebookKeys } from '@/api/queryKeys';

export function BrowserNotebookPage() {
	const { pid, nid } = useParams<{ pid: string; nid: string }>();
	return <BrowserEditor key={`${pid}/${nid}`} pid={pid!} nid={nid!} />;
}
function BrowserEditor({ pid, nid }: { pid: string; nid: string }) {
	const navigate = useNavigate();
	const newJob = useDisclosure();
	const cache = useQueryClient();
	const invalidate = useInvalidate();
	const { data: loaded, error: loadError } = useQuery({
		queryKey: notebookKeys.browserSource(pid, nid),
		queryFn: async ({ signal }) => {
			const { browser_runtime_url: url, jobs } = await cache.ensureQueryData(
				capabilitiesQueryOptions(),
			);
			if (!url) throw new Error('Browser compute is not enabled on this Hub.');
			return { url, jobs: jobs?.available, ...(await loadBrowserSource(pid, nid, signal)) };
		},
		// Refetching a launch snapshot would tear down the live kernel and discard edits.
		staleTime: 'static',
		gcTime: 0,
		retry: false,
	});
	const frame = useRef<HTMLIFrameElement>(null);
	const runtime = useRef<BrowserRuntimeHandle | null>(null);
	const [state, setState] = useState<BrowserRuntimeState>({ phase: 'loading', dirty: false });
	const [busy, setBusy] = useState(false);
	const [stopped, setStopped] = useState(false);
	const [actionError, setActionError] = useState<string>();
	// A save can acknowledge and navigate before React commits the clean state.
	const dirty = useRef(false);
	const blocker = useBlocker(() => dirty.current);
	const unavailable = state.phase === 'unavailable';
	const blocked = unavailable || state.phase === 'error';
	const active = !!loaded && !stopped && !unavailable;
	const leave = () => {
		void navigate(`/projects/${pid}`);
	};

	useEffect(() => {
		if (!active || !frame.current) return;
		let { revision, workspaceRevision } = loaded;
		try {
			const handle = createBrowserRuntime({
				iframe: frame.current,
				url: loaded.url,
				code: loaded.code,
				workspace: loaded.workspace,
				onState(next) {
					dirty.current = next.dirty;
					setState(next);
				},
				save: async (code, changes) => {
					if (changes) {
						({ revision, workspaceRevision } = await saveBrowserWorkspace(
							pid,
							nid,
							code,
							revision,
							workspaceRevision,
							changes,
						));
						invalidate(['workspace-search']);
					} else revision = await saveBrowserSource(pid, nid, code, revision);
					invalidate(
						notebookKeys.detail(pid, nid),
						notebookKeys.versions(pid, nid),
						notebookKeys.list(pid),
					);
				},
			});
			runtime.current = handle;
			return () => {
				runtime.current = null;
				handle.dispose();
			};
		} catch (error) {
			setState({
				phase: 'unavailable',
				dirty: false,
				error: error instanceof Error ? error.message : 'Runtime failed',
			});
		}
	}, [loaded, pid, nid, invalidate, active]);
	useBeforeUnload((event) => {
		if (dirty.current) event.preventDefault();
	});
	const act = async (action: 'save' | 'download' | 'archive' | 'stop' | 'exit') => {
		const handle = runtime.current;
		const leaving = action === 'exit';
		if (leaving && (!handle || blocked || state.phase === 'loading')) {
			leave();
			return;
		}
		if (!handle) return;
		setBusy(true);
		setActionError(undefined);
		try {
			if (action === 'download') await handle.download();
			else if (action === 'archive') await handle.downloadWorkspace();
			else await handle.save();
			if (action === 'stop' || leaving) {
				setStopped(true);
				if (leaving) leave();
			}
		} catch (error) {
			setActionError(error instanceof Error ? error.message : 'Operation failed');
		}
		setBusy(false);
	};
	const error = loadError?.message ?? actionError ?? state.error;
	const disabled = !active || busy || state.phase === 'loading';
	const canSave = !disabled && !blocked;
	const status = () => {
		if (stopped) return 'Stopped';
		if (loadError || unavailable) return 'Unavailable';
		if (blocked || (error && state.dirty)) return 'Not saved';
		if (state.phase === 'saving') return 'Saving…';
		if (state.phase === 'loading') return 'Loading browser runtime…';
		return state.dirty ? 'Unsaved changes' : 'Saved to Hub';
	};
	return (
		<div className="flex h-dvh flex-col">
			<PageTitle>{loaded?.title ?? 'Browser notebook'}</PageTitle>
			<header className="flex flex-wrap items-center gap-3 border-b bg-background p-3">
				<Button isDisabled={busy} onPress={() => void act('exit')}>
					Back to project
				</Button>
				<strong className="truncate">{loaded?.title ?? 'Notebook'}</strong>
				<span className="text-xs text-muted-foreground">Browser compute</span>
				<output className="ml-auto text-sm">{status()}</output>
				{active && loaded.jobs && <Button onPress={newJob.open}>New job</Button>}
				<Button isDisabled={disabled} onPress={() => void act('download')}>
					Download Python
				</Button>
				<Button isDisabled={disabled} onPress={() => void act('archive')}>
					Download workspace
				</Button>
				<Button isDisabled={!canSave || state.phase === 'saving'} onPress={() => void act('save')}>
					Save
				</Button>
				<Button isDisabled={!canSave} onPress={() => void act('stop')}>
					Save and stop
				</Button>
			</header>
			{active && loaded.jobs && newJob.isOpen && (
				<JobFormDialog
					isOpen
					onClose={newJob.close}
					projectId={pid}
					notebookId={nid}
					notebookTitle={loaded.title}
					unsaved={state.dirty}
				/>
			)}
			{error && (
				<p role="alert" className="border-b p-3 text-sm text-destructive">
					{error}
					{state.dirty && active
						? ' Keep this tab open and download your workspace before reopening.'
						: ''}
				</p>
			)}
			{active && (
				<iframe
					ref={frame}
					title="Browser notebook"
					className="min-h-0 w-full flex-1 border-0"
					style={{ visibility: state.phase === 'loading' ? 'hidden' : 'visible' }}
					inert={busy}
				/>
			)}
			{blocker.state === 'blocked' && (
				<ConfirmDialog
					isOpen
					onClose={blocker.reset}
					title="Leave without saving?"
					description={
						active
							? 'Your latest changes may be lost. Cancel and download your workspace to keep a copy.'
							: 'The editor is unavailable. Your latest changes may not have reached the Hub.'
					}
					confirmLabel="Leave without saving"
					onConfirm={blocker.proceed}
				/>
			)}
			{stopped && <p className="p-6">Your notebook is saved. The browser kernel has stopped.</p>}
		</div>
	);
}
