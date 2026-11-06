import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { NOTEBOOK_IFRAME_SANDBOX } from '@marimo-hub/notebook-bridge/host';
import type { RenderCommand, RenderStatus } from '@/fast-render/contract';
import { sameOriginUrl } from '@/fast-render/contract';

export function FastNotebookFrame({
	notebookId,
	moduleUrl,
	runtimeUrl,
	title,
	onFallback,
}: {
	notebookId: string;
	moduleUrl: string;
	runtimeUrl?: string;
	title: string;
	onFallback: () => void;
}) {
	const iframe = useRef<HTMLIFrameElement>(null);
	const port = useRef<MessagePort | null>(null);
	const generation = useRef(0);
	const [loaded, setLoaded] = useState(false);
	const [mounted, setMounted] = useState(false);
	const [liveUrl, setLiveUrl] = useState<string>();
	const currentRuntime = useRef<string | undefined>(undefined);
	const fallback = useEffectEvent(onFallback);
	useEffect(() => {
		if (mounted) return;
		const timer = setTimeout(() => fallback(), 10_000);
		return () => clearTimeout(timer);
	}, [mounted]);
	useEffect(() => {
		if (!loaded || !iframe.current?.contentWindow) return;
		const channel = new MessageChannel();
		let active = true;
		port.current = channel.port1;
		channel.port1.onmessage = (event: MessageEvent<RenderStatus>) => {
			if (!active) return;
			if (event.data.type === 'mounted') setMounted(true);
			if (event.data.type === 'live' && event.data.generation === generation.current)
				setLiveUrl(currentRuntime.current);
			if (event.data.type === 'failed') fallback();
		};
		iframe.current.contentWindow.postMessage({ type: 'marimohub:fast-render' }, location.origin, [
			channel.port2,
		]);
		channel.port1.postMessage({ type: 'mount', moduleUrl, notebookId } satisfies RenderCommand);
		return () => {
			active = false;
			channel.port1.postMessage({ type: 'dispose' } satisfies RenderCommand);
			channel.port1.close();
			port.current = null;
		};
	}, [loaded, moduleUrl, notebookId]);
	useEffect(() => {
		if (!runtimeUrl && currentRuntime.current) {
			generation.current++;
			fallback();
			return;
		}
		if (!mounted || !runtimeUrl || !port.current) return;
		try {
			const url = sameOriginUrl(runtimeUrl, location.href);
			currentRuntime.current = runtimeUrl;
			const next = ++generation.current;
			port.current.postMessage({ type: 'attach', url, generation: next } satisfies RenderCommand);
		} catch {
			fallback();
		}
	}, [mounted, runtimeUrl]);
	const live = runtimeUrl !== undefined && liveUrl === runtimeUrl;
	useEffect(() => {
		if (!mounted || !runtimeUrl || live) return;
		const timer = setTimeout(() => fallback(), 15_000);
		return () => clearTimeout(timer);
	}, [mounted, runtimeUrl, live]);
	return (
		<div className="flex size-full min-h-0 flex-col">
			{!live && (
				<output className="border-b bg-muted/50 px-3 py-2 text-xs text-muted-foreground">
					{mounted ? 'Saved view · Connecting to sandbox…' : 'Loading saved view…'}
				</output>
			)}
			<iframe
				ref={iframe}
				src="/fast-render.html"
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
