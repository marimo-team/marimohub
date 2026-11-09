import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { NOTEBOOK_IFRAME_SANDBOX } from '@marimo-hub/notebook-bridge/host';
import type { RenderCommand, RenderStatus } from '@/fast-render/contract';
import { sameOriginUrl } from '@/fast-render/contract';
import { withBasePath } from '@/lib/basePath';

interface FastNotebookFrameProps {
	notebookId: string;
	moduleUrl: string;
	runtimeUrl?: string;
	title: string;
	onFallback: () => void;
}

export function FastNotebookFrame(props: FastNotebookFrameProps) {
	return <FastFrameAttempt key={`${props.notebookId}:${props.moduleUrl}`} {...props} />;
}

function FastFrameAttempt({
	notebookId,
	moduleUrl,
	runtimeUrl,
	title,
	onFallback,
}: FastNotebookFrameProps) {
	const iframe = useRef<HTMLIFrameElement>(null);
	const port = useRef<MessagePort | null>(null);
	const [loaded, setLoaded] = useState(false);
	const [mounted, setMounted] = useState(false);
	const [connection, setConnection] = useState({
		url: runtimeUrl,
		generation: runtimeUrl ? 1 : 0,
		live: false,
	});
	if (connection.url !== runtimeUrl) {
		setConnection({ url: runtimeUrl, generation: connection.generation + 1, live: false });
	}
	const currentRuntime = useRef<string | undefined>(undefined);
	const fallback = useEffectEvent(onFallback);
	useEffect(() => {
		if (mounted) return;
		const timer = setTimeout(() => fallback(), 10_000);
		return () => clearTimeout(timer);
	}, [mounted]);
	useEffect(() => {
		if (!loaded || !iframe.current?.contentWindow) return;
		let active = true;
		let channel: MessageChannel | undefined;
		const disconnect = () => {
			if (!active) return;
			active = false;
			try {
				channel?.port1.postMessage({ type: 'dispose' } satisfies RenderCommand);
			} catch {
				/* The frame may already be gone. */
			}
			channel?.port1.close();
			channel?.port2.close();
			port.current = null;
		};
		try {
			channel = new MessageChannel();
			port.current = channel.port1;
			channel.port1.onmessage = (event: MessageEvent<RenderStatus>) => {
				if (!active) return;
				const status = event.data;
				if (status?.type === 'mounted') setMounted(true);
				if (status?.type === 'live')
					setConnection((current) =>
						status.generation === current.generation && current.url
							? { ...current, live: true }
							: current,
					);
				if (status?.type === 'failed') fallback();
			};
			iframe.current.contentWindow.postMessage({ type: 'marimohub:fast-render' }, location.origin, [
				channel.port2,
			]);
			channel.port1.postMessage({ type: 'mount', moduleUrl, notebookId } satisfies RenderCommand);
		} catch {
			disconnect();
			fallback();
		}
		return disconnect;
	}, [loaded, moduleUrl, notebookId]);
	useEffect(() => {
		if (!runtimeUrl && currentRuntime.current) {
			fallback();
			return;
		}
		if (!mounted || !runtimeUrl || !port.current) return;
		try {
			const url = sameOriginUrl(runtimeUrl, location.href);
			currentRuntime.current = runtimeUrl;
			port.current.postMessage({
				type: 'attach',
				url,
				generation: connection.generation,
			} satisfies RenderCommand);
		} catch {
			fallback();
		}
	}, [mounted, runtimeUrl, connection.generation]);
	const live = connection.live;
	useEffect(() => {
		if (!mounted || !runtimeUrl || live) return;
		const timer = setTimeout(() => fallback(), 15_000);
		return () => clearTimeout(timer);
	}, [mounted, runtimeUrl, live, connection.generation]);
	return (
		<div className="flex size-full min-h-0 flex-col">
			{!live && (
				<output className="border-b bg-muted/50 px-3 py-2 text-xs text-muted-foreground">
					{mounted ? 'Saved view · Connecting to sandbox…' : 'Loading saved view…'}
				</output>
			)}
			<iframe
				ref={iframe}
				src={withBasePath('/fast-render.html')}
				title={title}
				onLoad={() => setLoaded(true)}
				onError={() => onFallback()}
				className="min-h-0 flex-1 border-0"
				sandbox={NOTEBOOK_IFRAME_SANDBOX}
				allow="clipboard-read; clipboard-write"
			/>
		</div>
	);
}
