import { chatNotebookUrl, rememberChatNotebookView } from '@/lib/chatNotebookView';
import { useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { useHref, useLocation, useNavigate } from 'react-router-dom';
import { appNavigationHref } from '@marimo-hub/notebook-bridge/navigation';
import { createHostBridge, NOTEBOOK_IFRAME_SANDBOX } from '@marimo-hub/notebook-bridge/host';
import { notebookPath } from '@marimo-hub/notebook-bridge/path';
import type {
	AppNavigation,
	BridgeStatus,
	EditorView,
	QuerySnapshot,
} from '@marimo-hub/notebook-bridge/protocol';
import { ExternalLink, X } from 'lucide-react';
import { Button, LinkButton } from '@/components/ui/Button';
import { IconButton } from '@/components/ui/IconButton';
import { useTimeout } from '@/hooks/useTimeout';
import { notebookHomeSearch, trustedSandboxKeys } from '@/lib/notebookUrls';

const RECOVERY_DELAY_MS = 15_000;

interface NotebookFrameProps {
	chatEditorUser?: string;
	src?: string;
	title: string;
	sandboxUrl?: string;
	retrySrc?: string;
	onQuery?: (snapshot: QuerySnapshot) => boolean;
	/** The frame loaded something other than a page, such as an error body. */
	onUnusableDocument?: () => void;
}

export function NotebookFrame({ src, retrySrc, ...props }: NotebookFrameProps) {
	const [attempt, setAttempt] = useState(0);
	if (!src) return null;
	return (
		<FrameAttempt
			key={`${src}:${attempt}:${props.chatEditorUser ?? ''}`}
			{...props}
			retryUrl={retrySrc ?? src}
			onRetry={() => setAttempt((current) => current + 1)}
		/>
	);
}

function FrameAttempt({
	chatEditorUser,
	title,
	onRetry,
	sandboxUrl,
	onQuery,
	onUnusableDocument,
	retryUrl,
}: Omit<NotebookFrameProps, 'src' | 'retrySrc'> & { retryUrl: string; onRetry: () => void }) {
	const [{ src: launchSrc, compact }, setLaunch] = useState(() => {
		const url = chatNotebookUrl(retryUrl, chatEditorUser);
		return { src: url ?? retryUrl, compact: url !== null };
	});
	const [loaded, setLoaded] = useState(false);
	const [showRecovery, setShowRecovery] = useState(false);
	const showFullEditor = () => {
		if (retryUrl !== launchSrc) {
			setLoaded(false);
			setShowRecovery(false);
		}
		setLaunch({ src: retryUrl, compact: false });
	};
	const onUnsupportedView = useEffectEvent(showFullEditor);
	const [view, setView] = useState<EditorView>();
	const [switchStatus, setSwitchStatus] = useState<'idle' | 'pending' | 'failed'>('idle');
	const switchId = useRef(0);
	const bridgeRef = useRef<ReturnType<typeof createHostBridge>>(null);
	const switchView = async (next: EditorView) => {
		const bridge = bridgeRef.current;
		if (!bridge || !chatEditorUser) return;
		const id = ++switchId.current;
		setSwitchStatus('pending');
		const applied = await bridge.setView(next);
		if (bridge !== bridgeRef.current || id !== switchId.current) return;
		setSwitchStatus(applied ? 'idle' : 'failed');
		if (applied) rememberChatNotebookView(chatEditorUser, next);
	};
	const navigate = useNavigate();
	const location = useLocation();
	const [bridgeStatus, setBridgeStatus] = useState<BridgeStatus>();
	const appBaseUrl = new URL(useHref('/app/'), window.location.origin).href;
	const navigateApp = useEffectEvent((destination: AppNavigation) => {
		void navigate(appNavigationHref(destination));
		onRetry();
	});
	const frameRef = useRef<HTMLIFrameElement>(null);
	const receiveQuery = useEffectEvent((snapshot: QuerySnapshot) => onQuery?.(snapshot) ?? false);
	useLayoutEffect(() => {
		const iframe = frameRef.current;
		if (!iframe || !sandboxUrl) return;
		let bridge: ReturnType<typeof createHostBridge> | undefined;
		let active = true;
		try {
			const trusted = new URL(sandboxUrl, window.location.origin);
			bridge = createHostBridge({
				iframe,
				origin: new URL(launchSrc).origin,
				sandboxUrl: trusted.href,
				excludedKeys: trustedSandboxKeys(trusted.href),
				appBaseUrl,
				onNavigateApp: (destination) => {
					if (!active) return false;
					active = false;
					navigateApp(destination);
					return true;
				},
				onView:
					compact && chatEditorUser
						? (next) => {
								if (!active) return;
								setView(next);
								if (next) rememberChatNotebookView(chatEditorUser, next);
							}
						: undefined,
				onUnsupportedView: compact ? onUnsupportedView : undefined,
				onQuery: (snapshot) => active && receiveQuery(snapshot),
				onStatus: (status) => {
					if (!active) return;
					if (status !== 'connected') {
						switchId.current++;
						setSwitchStatus('idle');
					}
					iframe.dataset.notebookBridgeStatus = status;
					setBridgeStatus(status);
				},
			});
			bridgeRef.current = bridge;
		} catch {
			return;
		}
		return () => {
			active = false;
			bridgeRef.current = null;
			bridge?.dispose();
		};
	}, [sandboxUrl, launchSrc, appBaseUrl, compact, chatEditorUser]);
	const [pathHelpDismissed, setPathHelpDismissed] = useState(false);
	// A saved page path that no longer exists still fires load, so the stalled-load help never
	// appears and Retry would reopen the same page.
	const pathUnavailable =
		bridgeStatus === 'unavailable' &&
		notebookPath(location.search) !== undefined &&
		!pathHelpDismissed;

	// Cross-origin failures can also fire load; only offer help while loading is stalled.
	useTimeout(() => setShowRecovery(true), loaded ? null : RECOVERY_DELAY_MS);

	return (
		<div className="flex size-full min-h-0 flex-col">
			{compact && (
				<fieldset aria-label="Notebook view" className="flex items-center gap-1 border-b px-2 py-1">
					{(['present', 'edit'] as const).map((mode) => (
						<Button
							key={mode}
							size="sm"
							variant={view === mode ? 'default' : 'ghost'}
							aria-pressed={view === mode}
							isDisabled={!view || switchStatus === 'pending'}
							onPress={() => void switchView(mode)}
						>
							{mode === 'present' ? 'Preview' : 'Edit'}
						</Button>
					))}
					{(switchStatus === 'failed' || bridgeStatus === 'unavailable' || (!view && loaded)) && (
						<Button size="sm" variant="ghost" onPress={showFullEditor}>
							Show full editor
						</Button>
					)}
				</fieldset>
			)}
			{(showRecovery && !loaded) || pathUnavailable ? (
				<output className="flex flex-wrap items-center gap-3 border-b bg-muted/50 px-4 py-2 text-sm">
					<span className="min-w-0 flex-1">
						<span className="font-medium">Notebook not visible?</span>{' '}
						{pathUnavailable
							? 'The saved notebook page did not connect. Open the notebook home page, retry, or open it in a new window.'
							: 'The notebook did not finish loading. Retry or open it in a new window.'}
					</span>
					{pathUnavailable ? (
						<Button
							size="sm"
							onPress={() =>
								void navigate({
									pathname: location.pathname,
									search: notebookHomeSearch(location.search),
									hash: location.hash,
								})
							}
						>
							Open notebook home
						</Button>
					) : null}
					<Button size="sm" onPress={onRetry}>
						Retry
					</Button>
					<LinkButton to={retryUrl} target="_blank" rel="noopener noreferrer" size="sm">
						<ExternalLink className="size-3.5" />
						Open in new window
					</LinkButton>
					<IconButton
						label="Dismiss notebook help"
						onPress={() => {
							setShowRecovery(false);
							setPathHelpDismissed(true);
						}}
					>
						<X className="size-4" />
					</IconButton>
				</output>
			) : null}
			<iframe
				ref={frameRef}
				className="min-h-0 w-full flex-1 border-0"
				src={launchSrc}
				onLoad={(event) => {
					setLoaded(true);
					// A frame never retries its navigation, so an error body would stay on screen.
					// The document is readable only on the hub's own origin.
					let type: string | undefined;
					try {
						type = event.currentTarget.contentDocument?.contentType;
					} catch {
						return;
					}
					if (type !== undefined && type !== 'text/html') onUnusableDocument?.();
				}}
				sandbox={NOTEBOOK_IFRAME_SANDBOX}
				referrerPolicy="no-referrer"
				allow="clipboard-read; clipboard-write"
				title={title}
			/>
		</div>
	);
}
